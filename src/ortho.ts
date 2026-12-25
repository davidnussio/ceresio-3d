import {
	DataTexture,
	LinearFilter,
	LinearMipmapLinearFilter,
	RedFormat,
	RepeatWrapping,
	RGBAFormat,
	SRGBColorSpace,
	Texture,
	UnsignedByteType,
	Vector2,
	Vector4,
	type WebGLRenderer,
} from 'three';
import { type GeoFrame, overviewPieces } from './geo';

/**
 * Ortofoto a più risoluzioni, campionata per coordinata LV95 e condivisa da terreno,
 * tetti e alberi:
 *
 *  - una vista d'insieme di tutta l'area (da 2 a 5 m/px, secondo quanto è grande), preparata con i dati:
 *    arriva a pezzi di 10 km e diventa una texture sola, preceduta da una versione leggera con un quarto
 *    dei pixel per lato che arriva subito;
 *  - tre finestre mobili centrate davanti alla camera, riempite in streaming con i tile
 *    WMTS di SWISSIMAGE a 50, 25 e 10 cm/px.
 *
 * Ogni finestra è una texture con indirizzamento toroidale: il tile (col, riga) sta sempre
 * nella casella (col mod 8, riga mod 8), quindi muovendosi si ricaricano solo i tile nuovi
 * e la ripetizione della texture dà un filtraggio corretto anche sui bordi. Una texture 8×8
 * comune dice quali caselle contengono già il tile giusto: un canale per finestra. Una sola
 * texture, perché i telefoni concedono pochi campionatori per shader (13 sul Pixel 10 Pro) e
 * terreno ed edifici ne usano già altri otto tra ombre, ambiente e ortofoto.
 */
export const WMTS = 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/2056';
export const ORIGIN_E = 2420000; // angolo nord-ovest della griglia WMTS in LV95
export const ORIGIN_N = 1350000;
export const TILE_PX = 256;
const GRID = 8; // tile per lato di ogni finestra
const MAX_REQUESTS = 8;
const MAX_UPLOADS_PER_FRAME = 6;
const FADE_IN = 0.35; // s

/** Livelli WMTS: risoluzione in m/px e altezza dal suolo oltre cui il livello non serve. */
const LEVELS = [
	{ z: 26, res: 0.5, maxAgl: 1600 },
	{ z: 27, res: 0.25, maxAgl: 750 },
	{ z: 28, res: 0.1, maxAgl: 300 },
];

/** Rumore ripetibile a più ottave (valore medio 0.5), per grana e variazioni di colore. */
function makeNoise(size = 256): DataTexture {
	let seed = 12345;
	const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
	const out = new Float32Array(size * size);
	for (const [cells, weight] of [
		[8, 0.3],
		[32, 0.3],
		[128, 0.25],
		[256, 0.15],
	]) {
		const grid = Float32Array.from({ length: cells * cells }, rnd);
		const scale = cells / size;
		for (let y = 0; y < size; y++)
			for (let x = 0; x < size; x++) {
				const fx = x * scale;
				const fy = y * scale;
				const x0 = Math.floor(fx);
				const y0 = Math.floor(fy);
				const tx = fx - x0;
				const ty = fy - y0;
				const sx = tx * tx * (3 - 2 * tx);
				const sy = ty * ty * (3 - 2 * ty);
				const g = (i: number, j: number) => grid[(j % cells) * cells + (i % cells)];
				out[y * size + x] +=
					weight * ((g(x0, y0) * (1 - sx) + g(x0 + 1, y0) * sx) * (1 - sy) + (g(x0, y0 + 1) * (1 - sx) + g(x0 + 1, y0 + 1) * sx) * sy);
			}
	}
	const data = new Uint8Array(size * size);
	for (let i = 0; i < data.length; i++) data[i] = Math.min(255, Math.max(0, Math.round((0.5 + (out[i] - 0.5) * 1.9) * 255)));
	const tex = new DataTexture(data, size, size, RedFormat, UnsignedByteType);
	tex.wrapS = tex.wrapT = RepeatWrapping;
	tex.generateMipmaps = true;
	tex.minFilter = LinearMipmapLinearFilter;
	tex.magFilter = LinearFilter;
	tex.needsUpdate = true;
	return tex;
}

interface Slot {
	col: number;
	row: number;
	state: 'empty' | 'loading' | 'ready' | 'shown' | 'failed';
	alpha: number;
	abort?: AbortController;
	bitmap?: ImageBitmap;
}

interface Layer {
	span: number; // lato di un tile in metri
	maxAgl: number;
	z: number;
	color: DataTexture;
	slots: Slot[];
	c0: number; // primo tile della finestra
	r0: number;
	on: number; // 0..1, per accendere e spegnere il livello senza scatti
	win: Vector4;
}

export const ORTHO_LAYERS = LEVELS.length;

/** `part`: la parte dell'area che l'immagine copre, in frazioni dall'angolo sud-ovest. */
type OverviewListener = (image: ImageBitmap, part: { x: number; y: number; width: number; height: number }) => void;

/** GLSL: dichiarazioni e funzioni di campionamento. `lv` è in metri dall'angolo sud-ovest dell'area. */
export const ORTHO_GLSL = /* glsl */ `
uniform sampler2D uOverview;
uniform sampler2D uNoise;
uniform vec2 uAreaSize;
uniform sampler2D uValid;
${LEVELS.map((_, i) => `uniform sampler2D uClip${i};`).join('\n')}
uniform vec4 uClipUv[${LEVELS.length}];
uniform vec4 uClipWin[${LEVELS.length}];

// Le finestre coprono poche centinaia di metri attorno alla camera: fuori, cioè per quasi tutti i pixel
// di una vista dall'alto, le due letture per livello si saltano. Sul bordo della finestra il peso è già
// zero, quindi lì non conta che dentro un ramo la GPU scelga male il livello di mipmap.
vec3 orthoDetail( vec3 base, vec2 lv, float bias ) {
	vec3 c = base;
	${LEVELS.map(
		(_, i) => /* glsl */ `{
		vec4 w = uClipWin[${i}];
		vec2 d = abs( lv - w.xy ) / w.z;
		float edge = max( d.x, d.y );
		if ( w.w > 0.0 && edge < 0.94 ) {
			vec2 uv = lv * uClipUv[${i}].xy + uClipUv[${i}].zw;
			float m = w.w * ( 1.0 - smoothstep( 0.72, 0.94, edge ) ) * smoothstep( 0.5, 1.0, texture2D( uValid, uv ).${'rgba'[i]} );
			c = mix( c, texture2D( uClip${i}, uv, bias ).rgb, m );
		}
	}`,
	).join('\n\t')}
	return c;
}

vec3 orthoColor( vec2 lv, float bias ) {
	return orthoDetail( texture2D( uOverview, lv / uAreaSize, bias ).rgb, lv, bias );
}
`;

export class Ortho {
	readonly uniforms: Record<string, { value: unknown }>;
	private renderer: WebGLRenderer;
	private frame: GeoFrame;
	private layers: Layer[];
	/** Caselle già riempite: 8×8, un canale per finestra (vedi sopra). */
	private valid: DataTexture;
	private inflight = 0;
	private overviewListeners: OverviewListener[] = [];
	/** Vista d'insieme completa in arrivo: la texture e i pezzi già decodificati, da copiarci uno per frame. */
	private assembling: { tex: DataTexture; todo: { bitmap: ImageBitmap; x: number; y: number }[] } | null = null;
	/** Pixel per km della vista d'insieme completa (non di quella leggera che la precede). */
	readonly overviewPxPerKm: number;

	constructor(frame: GeoFrame, renderer: WebGLRenderer) {
		this.frame = frame;
		this.renderer = renderer;
		const { area } = frame.meta;
		const anisotropy = renderer.capabilities.getMaxAnisotropy();

		// Vista d'insieme: 512 px per km finché l'area sta in una texture da 4096 (lo decide prepare-data).
		this.overviewPxPerKm = frame.meta.overviewPx;
		// un colore medio finché non arriva la prima immagine
		const placeholder = new DataTexture(new Uint8Array([0x5f, 0x6b, 0x52, 255]), 1, 1, RGBAFormat, UnsignedByteType);
		placeholder.colorSpace = SRGBColorSpace;
		placeholder.needsUpdate = true;

		this.layers = LEVELS.map(({ z, res, maxAgl }) => {
			const size = TILE_PX * GRID;
			const color = new DataTexture(new Uint8Array(size * size * 4), size, size, RGBAFormat, UnsignedByteType);
			color.colorSpace = SRGBColorSpace;
			color.wrapS = color.wrapT = RepeatWrapping;
			color.generateMipmaps = true;
			color.minFilter = LinearMipmapLinearFilter;
			color.magFilter = LinearFilter;
			color.anisotropy = anisotropy;
			color.needsUpdate = true;
			// dopo il primo caricamento i dati a zero non servono più: li aggiornano solo le copie parziali
			color.onUpdate = () => {
				(color.image as { data: Uint8Array | null }).data = null;
			};

			const slots: Slot[] = Array.from({ length: GRID * GRID }, () => ({ col: NaN, row: NaN, state: 'empty', alpha: 0 }));
			return { span: TILE_PX * res, maxAgl, z, color, slots, c0: NaN, r0: NaN, on: 0, win: new Vector4() };
		});

		this.valid = new DataTexture(new Uint8Array(GRID * GRID * 4), GRID, GRID, RGBAFormat, UnsignedByteType);
		this.valid.wrapS = this.valid.wrapT = RepeatWrapping;
		this.valid.minFilter = this.valid.magFilter = LinearFilter;
		this.valid.needsUpdate = true;

		const frac = (v: number) => v - Math.floor(v);
		this.uniforms = {
			uOverview: { value: placeholder },
			uNoise: { value: makeNoise() },
			uValid: { value: this.valid },
			uAreaSize: { value: new Vector2(area.e1 - area.e0, area.n1 - area.n0) },
			uClipUv: {
				value: this.layers.map((l) => {
					const s = 1 / (GRID * l.span);
					return new Vector4(s, -s, frac((area.e0 - ORIGIN_E) * s), frac((ORIGIN_N - area.n0) * s));
				}),
			},
			uClipWin: { value: this.layers.map((l) => l.win) },
		};
		this.layers.forEach((l, i) => {
			this.uniforms[`uClip${i}`] = { value: l.color };
		});
		void this.loadOverview(anisotropy);
	}

	/**
	 * Chiamata con ogni immagine della vista d'insieme appena decodificata, capovolta (la riga 0 è il sud):
	 * prima la leggera, poi i pezzi della completa. L'immagine vale solo durante la chiamata. Va
	 * registrata nello stesso giro di eventi in cui si crea `Ortho`.
	 */
	onOverview(fn: OverviewListener) {
		this.overviewListeners.push(fn);
	}

	/** Mette in uso una vista d'insieme: gli shader condividono l'oggetto uniform, basta cambiarne il valore. */
	private showOverview(tex: Texture) {
		const old = this.uniforms.uOverview.value as Texture;
		this.uniforms.uOverview.value = tex;
		old.dispose();
	}

	private async loadOverview(anisotropy: number) {
		const decode = async (name: string) => {
			const res = await fetch(this.frame.dataUrl(name));
			if (!res.ok) throw new Error(`${name}: ${res.status}`);
			// decodifica fuori dal thread principale; capovolta qui perché le ImageBitmap ignorano flipY
			return createImageBitmap(await res.blob(), { imageOrientation: 'flipY' });
		};
		const { width, height, pieces } = overviewPieces(this.frame.meta);
		try {
			const bitmap = await decode('overview-low.jpg');
			for (const fn of this.overviewListeners) fn(bitmap, { x: 0, y: 0, width: 1, height: 1 });
			const tex = new Texture(bitmap);
			tex.flipY = false;
			tex.colorSpace = SRGBColorSpace;
			tex.anisotropy = anisotropy;
			tex.onUpdate = () => bitmap.close(); // dopo l'invio alla GPU
			tex.needsUpdate = true;
			this.showOverview(tex);
		} catch (err) {
			console.warn('Vista d\'insieme leggera non caricata (esegui "pnpm prepare-data")', err);
		}
		// La completa è una texture sola anche se arriva a pezzi: i telefoni concedono pochi campionatori.
		// Qui se ne riserva lo spazio sulla GPU; i pezzi ci entrano uno per frame (vedi update) e la texture
		// prende il posto della leggera quando ci sono tutti.
		try {
			const bitmaps = await Promise.all(
				pieces.map(async (piece) => {
					const bitmap = await decode(piece.name);
					for (const fn of this.overviewListeners) fn(bitmap, { x: piece.x / width, y: piece.y / height, width: piece.width / width, height: piece.height / height });
					return bitmap;
				}),
			);
			const tex = new DataTexture(null, width, height, RGBAFormat, UnsignedByteType);
			tex.source.dataReady = false; // solo lo spazio: nessun pixel da mandare
			tex.colorSpace = SRGBColorSpace;
			tex.generateMipmaps = true;
			tex.minFilter = LinearMipmapLinearFilter;
			tex.magFilter = LinearFilter;
			tex.anisotropy = anisotropy;
			tex.needsUpdate = true;
			this.assembling = { tex, todo: pieces.map((piece, i) => ({ bitmap: bitmaps[i], x: piece.x, y: piece.y })) };
		} catch (err) {
			console.warn('Vista d\'insieme completa non caricata (esegui "pnpm prepare-data")', err);
		}
	}

	/** Copia nella vista d'insieme completa un pezzo già decodificato: sono fino a 16 MB da mandare alla GPU. */
	private assemble() {
		if (!this.assembling) return;
		const { tex, todo } = this.assembling;
		const { bitmap, x, y } = todo.pop()!;
		// i livelli di mipmap si rifanno una volta sola, con l'ultimo pezzo
		tex.generateMipmaps = todo.length === 0;
		this.renderer.copyTextureToTexture(new Texture(bitmap), tex, null, new Vector2(x, y));
		bitmap.close();
		if (todo.length) return;
		this.showOverview(tex);
		this.assembling = null;
	}

	/**
	 * Sposta le finestre e carica i tile mancanti.
	 * @param e,n   posizione della camera in LV95
	 * @param dirE,dirN  direzione di vista sul piano (non normalizzata: più è orizzontale, più la finestra avanza)
	 * @param agl   altezza della camera dal suolo
	 */
	update(dt: number, e: number, n: number, dirE: number, dirN: number, agl: number) {
		this.assemble();
		const { area } = this.frame.meta;
		const wanted: { layer: Layer; slot: Slot; index: number; d: number; li: number }[] = [];
		let uploads = 0;

		this.layers.forEach((l, li) => {
			const active = agl < l.maxAgl;
			l.on = Math.min(1, Math.max(0, l.on + (active ? dt : -dt) / 0.6));
			if (active) {
				// la finestra guarda avanti: è lì che la risoluzione si vede
				const ahead = l.span * GRID * 0.3;
				const fc = (e + dirE * ahead - ORIGIN_E) / l.span - GRID / 2;
				const fr = (ORIGIN_N - (n + dirN * ahead)) / l.span - GRID / 2;
				if (!(Math.abs(fc - l.c0) <= 0.75)) l.c0 = Math.round(fc);
				if (!(Math.abs(fr - l.r0) <= 0.75)) l.r0 = Math.round(fr);

				for (let j = 0; j < GRID; j++)
					for (let i = 0; i < GRID; i++) {
						const col = l.c0 + i;
						const row = l.r0 + j;
						const index = (((row % GRID) + GRID) % GRID) * GRID + (((col % GRID) + GRID) % GRID);
						let slot = l.slots[index];
						if (slot.col !== col || slot.row !== row) {
							slot.abort?.abort();
							slot.bitmap?.close();
							slot = l.slots[index] = { col, row, state: 'empty', alpha: 0 };
							this.valid.image.data![index * 4 + li] = 0;
							this.valid.needsUpdate = true;
						}
						if (slot.state === 'empty') {
							const ce = ORIGIN_E + (col + 0.5) * l.span;
							const cn = ORIGIN_N - (row + 0.5) * l.span;
							wanted.push({ layer: l, slot, index, li, d: Math.hypot(ce - e, cn - n) });
						} else if (slot.state === 'ready' && uploads < MAX_UPLOADS_PER_FRAME) {
							uploads++;
							const src = new Texture(slot.bitmap);
							this.renderer.copyTextureToTexture(
								src,
								l.color,
								null,
								new Vector2((index % GRID) * TILE_PX, Math.floor(index / GRID) * TILE_PX),
							);
							slot.bitmap!.close();
							slot.bitmap = undefined;
							slot.state = 'shown';
						}
						if (slot.state === 'shown' && slot.alpha < 1) {
							slot.alpha = Math.min(1, slot.alpha + dt / FADE_IN);
							this.valid.image.data![index * 4 + li] = Math.round(slot.alpha * 255);
							this.valid.needsUpdate = true;
						}
					}
			}
			l.win.set(
				ORIGIN_E + (l.c0 + GRID / 2) * l.span - area.e0,
				ORIGIN_N - (l.r0 + GRID / 2) * l.span - area.n0,
				(GRID / 2) * l.span,
				Number.isNaN(l.c0) ? 0 : l.on,
			);
		});

		if (this.inflight >= MAX_REQUESTS || !wanted.length) return;
		// prima i livelli grossolani, poi i tile più vicini
		wanted.sort((a, b) => a.li - b.li || a.d - b.d);
		for (const w of wanted) {
			if (this.inflight >= MAX_REQUESTS) break;
			this.load(w.layer, w.slot);
		}
	}

	private async load(layer: Layer, slot: Slot) {
		slot.state = 'loading';
		slot.abort = new AbortController();
		this.inflight++;
		try {
			const res = await fetch(`${WMTS}/${layer.z}/${slot.col}/${slot.row}.jpeg`, { signal: slot.abort.signal });
			if (!res.ok) throw new Error(String(res.status));
			const bitmap = await createImageBitmap(await res.blob());
			if (slot.abort.signal.aborted) bitmap.close();
			else {
				slot.bitmap = bitmap;
				slot.state = 'ready';
			}
		} catch {
			// fuori copertura (oltre confine) o richiesta annullata: resta l'ortofoto di base
			if (!slot.abort.signal.aborted) slot.state = 'failed';
		} finally {
			this.inflight--;
		}
	}
}
