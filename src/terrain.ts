import {
	BufferAttribute,
	BufferGeometry,
	DoubleSide,
	Group,
	MathUtils,
	Mesh,
	MeshBasicMaterial,
	MeshStandardMaterial,
	type PerspectiveCamera,
	SRGBColorSpace,
	Texture,
	Vector2,
	Vector3,
	type WebGLRenderer,
} from 'three';
import type { Lit } from './atmosphere';
import type { GeoFrame } from './geo';
import { ORTHO_GLSL, type Ortho } from './ortho';

/**
 * Livelli di dettaglio del terreno: passo della griglia in metri (multipli del passo
 * dei dati, divisori del lato di un riquadro). Il livello si sceglie per riquadri di 200 m, 25 per
 * km²: per ogni riquadro e livello si calcola lo scarto di quota rispetto alla griglia piena (quantile
 * ERROR_QUANTILE), e a ogni frame si sceglie il livello più grossolano il cui errore, proiettato sullo
 * schermo, resta sotto MAX_PIXEL_ERROR. Scegliendo per km² interi, un km² con un angolo vicino alla
 * camera si disegnava tutto al dettaglio pieno, 125 mila triangoli: il terreno era la parte più
 * costosa della scena.
 *
 * I vertici di un livello restano un buffer solo per km², costruito quando un suo riquadro lo vuole.
 * Di quel buffer si disegnano i riquadri che mostrano quel livello: nell'indice i triangoli sono
 * raggruppati per riquadro, e i riquadri contigui vanno in una chiamata sola. Ogni riquadro ha i suoi
 * bordi verticali (skirt), che coprono le fessure verso un vicino a un altro livello. Un km² tutto
 * allo stesso livello, cioè quasi tutti quelli lontani, usa un secondo indice con i bordi solo sul
 * perimetro.
 *
 * All'avvio esiste solo il livello più grossolano di ogni km². Gli altri si costruiscono quando
 * servono, con un tempo massimo per frame, e si liberano dopo KEEP_SECONDS senza essere mostrati:
 * in memoria restano solo i livelli fini attorno alla camera. Lo stesso vale per l'ortofoto del
 * km² (1 m/px): da lontano basta la vista d'insieme di `Ortho`.
 */
const LEVEL_STEPS = [4, 8, 20, 40];
const TILES = 5; // riquadri per lato in un km²
const TILE_COUNT = TILES * TILES;
/**
 * I livelli da qui in su si scelgono per km² intero: è il più fine tra quelli che i suoi riquadri
 * vorrebbero. Scelti per riquadro, il confine tra 20 e 40 m (un cerchio di qualche chilometro attorno
 * alla camera) spezzerebbe ogni km² che attraversa in una chiamata di disegno per riga di riquadri.
 */
const COARSE_FROM = 2;
const MAX_PIXEL_ERROR = 2; // in pixel CSS; su smartphone e tablet di più, vedi src/main.ts
/**
 * Passo della griglia che fa ombra. Il terreno che si vede non proietta ombre: ogni cascata dovrebbe
 * ridisegnare interi km² al dettaglio scelto per la camera (125 mila triangoli l'uno da vicino), e su un
 * telefono erano i due terzi dei triangoli di un frame. Le proietta una copia grossolana, 5 mila
 * triangoli per km², con ogni nodo alla quota più bassa dei dintorni: sta sempre sotto il terreno vero,
 * quindi non mette in ombra quello che è al sole. In cambio l'ombra di una collina comincia qualche
 * metro dopo e un muretto non ne fa.
 */
const SHADOW_STEP = 20;
// Errore di un livello in un riquadro = questo quantile dello scarto di quota: il massimo è dominato
// da pochi punti (pareti di roccia, argini) e terrebbe il riquadro al dettaglio pieno fino a chilometri
// di distanza. Un riquadro ha 2601 nodi: se ne lasciano fuori una cinquantina.
const ERROR_QUANTILE = 0.98;
const HYSTERESIS = 0.8; // per passare a un livello più grossolano serve un margine
const BASIS_SPACING = 50; // m, griglia di interpolazione della base locale
// Il fondale del lago (piatto, 25 cm sotto l'acqua) viene abbassato: così vicino alla superficie
// dell'acqua, da lontano il buffer di profondità non riuscirebbe a distinguerli.
const LAKE_BED_DROP = 40;
const KEEP_SECONDS = 8; // un livello o un'ortofoto non più usati restano in memoria così a lungo
const BUILD_BUDGET_MS = 4; // tempo per costruire livelli in un frame (almeno uno si costruisce sempre)
const SHADOW_BUDGET_MS = 2; // tempo per costruire le copie che fanno ombra, dopo l'avvio
const JUMP = 400; // m: dopo un salto della camera si costruisce subito tutto quello che serve
const MAP_MARGIN = 1.3; // l'ortofoto del km² si libera a questa frazione oltre la distanza a cui si carica

/** Un livello di un km²: gli stessi vertici con due indici, tutto il km² oppure riquadro per riquadro. */
interface Level {
	whole: Mesh;
	split: Mesh;
}

interface Chunk {
	e: number; // angolo sud-ovest in LV95
	n: number;
	mat: MeshStandardMaterial;
	levels: (Level | null)[]; // costruiti a richiesta
	idle: number[]; // secondi da quando il livello non è mostrato né voluto
	skirt: number;
	box: { min: Vector3; max: Vector3 };
	tileBox: Float32Array; // per riquadro: minimo e massimo in x, y, z
	tileErrors: Float32Array; // per riquadro e livello: errore di quota (m), vedi ERROR_QUANTILE
	worst: number; // errore del livello più grossolano nel riquadro peggiore
	want: Uint8Array; // per riquadro: livello scelto dall'errore in pixel
	shown: Uint8Array; // per riquadro: livello mostrato, il più vicino a `want` tra quelli già costruiti
	coarse: boolean; // tutti i riquadri vogliono e mostrano il livello più grossolano
	dirty: boolean; // è cambiato che cosa mostra qualche riquadro, o quali livelli esistono
	map: Texture | null; // ortofoto del km², a richiesta
	mapState: 'none' | 'loading' | 'ready';
	mapIdle: number;
	d: number; // distanza dalla camera all'ultimo aggiornamento
}

/** Dopo l'invio alla GPU la copia in memoria non serve più: il terreno non si legge mai dalla mesh. */
function freeAfterUpload(this: BufferAttribute) {
	(this as { array: unknown }).array = null;
}

/**
 * Vertici di un livello con `k` segmenti per lato: la griglia, poi i vertici abbassati delle skirt lungo
 * le righe e le colonne che separano i riquadri (e lungo il perimetro).
 */
const skirtRow = (k: number, q: number, i: number) => (k + 1) * (k + 1) + q * (k + 1) + i;
const skirtColumn = (k: number, p: number, j: number) => (k + 1) * (k + 1) + (TILES + 1 + p) * (k + 1) + j;
const vertexCount = (k: number) => (k + 1) * (k + 1) + 2 * (TILES + 1) * (k + 1);

/** Una skirt lungo un bordo: per ogni segmento una fascia verso il basso, in entrambi gli orientamenti, così si vede da ogni lato. */
function pushSkirt(out: number[], count: number, top: (t: number) => number, bottom: (t: number) => number) {
	for (let t = 0; t < count; t++) {
		const a = top(t);
		const b = top(t + 1);
		const c = bottom(t);
		const d = bottom(t + 1);
		out.push(a, b, c, b, d, c, a, c, b, b, c, d);
	}
}

/** Triangoli della griglia tra due righe e due colonne. */
function pushGrid(out: number[], side: number, i0: number, i1: number, j0: number, j1: number) {
	for (let j = j0; j < j1; j++)
		for (let i = i0; i < i1; i++) {
			const a = j * side + i;
			const b = a + 1;
			const c = a + side;
			const d = c + 1;
			// j cresce verso nord (-z): ordine antiorario visto dall'alto
			out.push(a, b, c, b, d, c);
		}
}

const indexAttribute = (k: number, out: number[]) => new BufferAttribute(vertexCount(k) > 65535 ? new Uint32Array(out) : new Uint16Array(out), 1);

/** Indice di un km² intero, condiviso da tutti i km² di un livello: la griglia e le skirt sul perimetro. */
function makeWholeIndex(k: number) {
	const side = k + 1;
	const out: number[] = [];
	pushGrid(out, side, 0, k, 0, k);
	pushSkirt(out, k, (t) => t, (t) => skirtRow(k, 0, t)); // sud
	pushSkirt(out, k, (t) => k * side + t, (t) => skirtRow(k, TILES, t)); // nord
	pushSkirt(out, k, (t) => t * side, (t) => skirtColumn(k, 0, t)); // ovest
	pushSkirt(out, k, (t) => t * side + k, (t) => skirtColumn(k, TILES, t)); // est
	return indexAttribute(k, out);
}

/** Indice a riquadri: per ognuno, da sud-ovest e per righe, la sua griglia e le skirt sui quattro lati. */
function makeSplitIndex(k: number) {
	const side = k + 1;
	const t = k / TILES;
	const out: number[] = [];
	for (let sy = 0; sy < TILES; sy++)
		for (let sx = 0; sx < TILES; sx++) {
			const i0 = sx * t;
			const j0 = sy * t;
			pushGrid(out, side, i0, i0 + t, j0, j0 + t);
			pushSkirt(out, t, (s) => j0 * side + i0 + s, (s) => skirtRow(k, sy, i0 + s));
			pushSkirt(out, t, (s) => (j0 + t) * side + i0 + s, (s) => skirtRow(k, sy + 1, i0 + s));
			pushSkirt(out, t, (s) => (j0 + s) * side + i0, (s) => skirtColumn(k, sx, j0 + s));
			pushSkirt(out, t, (s) => (j0 + s) * side + i0 + t, (s) => skirtColumn(k, sx + 1, j0 + s));
		}
	return indexAttribute(k, out);
}

/** `lakeLevel`: quota dell'acqua; il terreno piatto appena sotto è il fondale (vedi LAKE_BED_DROP). */
export function buildTerrain(frame: GeoFrame, renderer: WebGLRenderer, lit: Lit, ortho: Ortho, lakeLevel = -Infinity, pixelError = MAX_PIXEL_ERROR) {
	const { area, step, cols, rows } = frame.meta;
	const group = new Group();
	group.name = 'terrain';
	const anisotropy = renderer.capabilities.getMaxAnisotropy();
	const h = frame.heights;
	const wholeIndices = LEVEL_STEPS.map((s) => makeWholeIndex(1000 / s));
	const splitIndices = LEVEL_STEPS.map((s) => makeSplitIndex(1000 / s));
	/** Indici di un riquadro nell'indice a riquadri di ogni livello. */
	const perTile = splitIndices.map((index) => index.count / TILE_COUNT);

	// Base locale interpolata: posizione(E, N, quota) ≈ P(E, N) + quota * U(E, N).
	// Evita la trigonometria per ogni vertice; l'errore è di micron.
	const bCols = (area.e1 - area.e0) / BASIS_SPACING + 1;
	const bRows = (area.n1 - area.n0) / BASIS_SPACING + 1;
	const P = new Float64Array(bCols * bRows * 3);
	const U = new Float64Array(bCols * bRows * 3);
	const a = new Vector3();
	const b = new Vector3();
	for (let r = 0; r < bRows; r++)
		for (let c = 0; c < bCols; c++) {
			const e = area.e0 + c * BASIS_SPACING;
			const n = area.n0 + r * BASIS_SPACING;
			frame.toLocal(e, n, 0, a);
			frame.toLocal(e, n, 1000, b).sub(a).divideScalar(1000);
			const o = (r * bCols + c) * 3;
			P.set([a.x, a.y, a.z], o);
			U.set([b.x, b.y, b.z], o);
		}
	const local = (e: number, n: number, height: number, out: Float32Array, o: number) => {
		const fx = Math.min((e - area.e0) / BASIS_SPACING, bCols - 1.000001);
		const fy = Math.min((n - area.n0) / BASIS_SPACING, bRows - 1.000001);
		const x0 = Math.floor(fx);
		const y0 = Math.floor(fy);
		const tx = fx - x0;
		const ty = fy - y0;
		const i00 = (y0 * bCols + x0) * 3;
		const i10 = i00 + 3;
		const i01 = i00 + bCols * 3;
		const i11 = i01 + 3;
		const w00 = (1 - tx) * (1 - ty);
		const w10 = tx * (1 - ty);
		const w01 = (1 - tx) * ty;
		const w11 = tx * ty;
		for (let k = 0; k < 3; k++) {
			const p = P[i00 + k] * w00 + P[i10 + k] * w10 + P[i01 + k] * w01 + P[i11 + k] * w11;
			const u = U[i00 + k] * w00 + U[i10 + k] * w10 + U[i01 + k] * w01 + U[i11 + k] * w11;
			out[o + k] = p + height * u;
		}
	};

	const H = (c: number, r: number) => h[Math.min(Math.max(r, 0), rows - 1) * cols + Math.min(Math.max(c, 0), cols - 1)];

	/** Geometria di un livello di un km²: griglia più bordi abbassati (skirt), con i due indici. */
	const buildLevel = (ch: Chunk, li: number) => {
		const s = LEVEL_STEPS[li];
		const c0 = (ch.e - area.e0) / step;
		const r0 = (ch.n - area.n0) / step;
		const k = 1000 / s;
		const m = s / step;
		const side = k + 1;
		const count = vertexCount(k);
		const pos = new Float32Array(count * 3);
		// normali e uv a 16 bit: 22 byte per vertice invece di 32
		const nor = new Int16Array(count * 3);
		const uv = new Uint16Array(count * 2);
		for (let j = 0; j < side; j++)
			for (let i = 0; i < side; i++) {
				const c = c0 + i * m;
				const r = r0 + j * m;
				const v = j * side + i;
				const height = H(c, r);
				local(ch.e + i * s, ch.n + j * s, height < lakeLevel - 0.15 ? height - LAKE_BED_DROP : height, pos, v * 3);
				// normale dalla griglia piena: i livelli grossolani conservano il rilievo nella luce
				const dE = (H(c + 1, r) - H(c - 1, r)) / (2 * step);
				const dN = (H(c, r + 1) - H(c, r - 1)) / (2 * step);
				const len = Math.hypot(dE, 1, dN) / 32767;
				nor[v * 3] = Math.round(-dE / len);
				nor[v * 3 + 1] = Math.round(1 / len);
				nor[v * 3 + 2] = Math.round(dN / len);
				uv[v * 2] = Math.round((i / k) * 65535);
				uv[v * 2 + 1] = Math.round((j / k) * 65535);
			}
		// vertici abbassati per le skirt: lungo le righe e le colonne tra un riquadro e l'altro
		const lower = (src: number, dst: number) => {
			pos[dst * 3] = pos[src * 3];
			pos[dst * 3 + 1] = pos[src * 3 + 1] - ch.skirt;
			pos[dst * 3 + 2] = pos[src * 3 + 2];
			nor.copyWithin(dst * 3, src * 3, src * 3 + 3);
			uv.copyWithin(dst * 2, src * 2, src * 2 + 2);
		};
		for (let line = 0; line <= TILES; line++) {
			const at = (line * k) / TILES;
			for (let t = 0; t < side; t++) {
				lower(at * side + t, skirtRow(k, line, t));
				lower(t * side + at, skirtColumn(k, line, t));
			}
		}

		// gli stessi vertici per i due mesh: tutto il km², oppure i soli riquadri che mostrano questo livello
		const attributes = {
			position: new BufferAttribute(pos, 3).onUpload(freeAfterUpload),
			normal: new BufferAttribute(nor, 3, true).onUpload(freeAfterUpload),
			uv: new BufferAttribute(uv, 2, true).onUpload(freeAfterUpload),
		};
		const make = (index: BufferAttribute, material: MeshStandardMaterial | MeshStandardMaterial[], name: string) => {
			const geom = new BufferGeometry();
			for (const [key, attribute] of Object.entries(attributes)) geom.setAttribute(key, attribute);
			geom.setIndex(index);
			const mesh = new Mesh(geom, material);
			if (import.meta.env.DEV) mesh.userData.top = ch.box.max.y;
			mesh.name = `terrain_${ch.e / 1000}_${ch.n / 1000}_lod${li}${name}`;
			mesh.castShadow = false; // l'ombra la fa la copia grossolana, vedi SHADOW_STEP
			mesh.receiveShadow = true;
			mesh.visible = false;
			group.add(mesh);
			return mesh;
		};
		const whole = make(wholeIndices[li], ch.mat, '');
		// il materiale in un array: così valgono i gruppi della geometria, cioè i riquadri da disegnare
		const split = make(splitIndices[li], [ch.mat], '_riquadri');
		whole.geometry.computeBoundingSphere();
		split.geometry.boundingSphere = whole.geometry.boundingSphere!.clone();
		ch.levels[li] = { whole, split };
		ch.idle[li] = 0;
		ch.dirty = true;
	};

	const dropLevel = (ch: Chunk, li: number) => {
		const { whole, split } = ch.levels[li]!;
		group.remove(whole, split);
		// I due mesh hanno gli stessi vertici: vanno liberati insieme. Gli indici sono condivisi da tutti i
		// km² del livello: dispose() li toglie dalla GPU, ma three.js li rimanda al primo che li usa.
		whole.geometry.dispose();
		split.geometry.dispose();
		ch.levels[li] = null;
	};

	/** Mostra, di ogni livello di un km², i riquadri a cui tocca: tutto il km², alcuni, nessuno. */
	const draw = (ch: Chunk) => {
		ch.levels.forEach((level, li) => {
			if (!level) return;
			let count = 0;
			for (let t = 0; t < TILE_COUNT; t++) if (ch.shown[t] === li) count++;
			level.whole.visible = count === TILE_COUNT;
			level.split.visible = count > 0 && count < TILE_COUNT;
			if (!level.split.visible) return;
			// riquadri contigui nell'indice: un gruppo, cioè una chiamata di disegno
			const geom = level.split.geometry;
			geom.clearGroups();
			let from = -1;
			for (let t = 0; t <= TILE_COUNT; t++) {
				const on = t < TILE_COUNT && ch.shown[t] === li;
				if (on && from < 0) from = t;
				else if (!on && from >= 0) {
					geom.addGroup(from * perTile[li], (t - from) * perTile[li], 0);
					from = -1;
				}
			}
		});
		ch.dirty = false;
	};

	/** Ortofoto del km² a 1 m/px, decodificata fuori dal thread principale. */
	const loadMap = async (ch: Chunk) => {
		ch.mapState = 'loading';
		try {
			const res = await fetch(frame.dataUrl(`ortho/${ch.e / 1000}_${ch.n / 1000}.jpg`));
			if (!res.ok) throw new Error(String(res.status));
			const bitmap = await createImageBitmap(await res.blob(), { imageOrientation: 'flipY' });
			if (ch.mapState !== 'loading') {
				bitmap.close(); // nel frattempo la camera si è allontanata
				return;
			}
			const tex = new Texture(bitmap);
			tex.flipY = false; // già capovolta alla decodifica
			tex.colorSpace = SRGBColorSpace;
			tex.anisotropy = anisotropy;
			tex.needsUpdate = true;
			tex.onUpdate = () => bitmap.close(); // dopo l'invio alla GPU
			ch.map = ch.mat.map = tex;
			ch.mat.needsUpdate = true;
			ch.mapState = 'ready';
			ch.mapIdle = 0;
		} catch {
			ch.mapState = 'none'; // si riprova quando il km² torna vicino
			ch.mapIdle = -30; // ma non subito
		}
	};

	const dropMap = (ch: Chunk) => {
		ch.map?.dispose();
		ch.map = ch.mat.map = null;
		ch.mat.needsUpdate = true;
		ch.mapState = 'none';
		ch.mapIdle = 0;
	};

	// Copia del terreno che fa solo ombra. I triangoli sono girati al contrario: da sopra, cioè da dove
	// sta sempre la camera, sono facce posteriori e la scheda grafica le scarta subito; la luce li vede
	// perché per le ombre vale `shadowSide`. Così il mesh sta in scena senza costare nel disegno.
	const shadowSide = 1000 / SHADOW_STEP + 1;
	const shadowIndex: number[] = [];
	for (let j = 0; j < shadowSide - 1; j++)
		for (let i = 0; i < shadowSide - 1; i++) {
			const a = j * shadowSide + i;
			shadowIndex.push(a, a + shadowSide, a + 1, a + 1, a + shadowSide, a + shadowSide + 1);
		}
	const shadowIndices = new BufferAttribute(new Uint16Array(shadowIndex), 1);
	const shadowMaterial = new MeshBasicMaterial({ colorWrite: false, depthWrite: false, fog: false, shadowSide: DoubleSide });
	const buildShadow = ({ e, n }: Chunk) => {
		const m = SHADOW_STEP / step;
		const c0 = (e - area.e0) / step;
		const r0 = (n - area.n0) / step;
		// quota più bassa entro un passo, prima lungo le righe poi lungo le colonne
		const rowsSpan = (shadowSide - 1) * m + 2 * m + 1;
		const rowMin = new Float32Array(rowsSpan * shadowSide);
		for (let r = 0; r < rowsSpan; r++)
			for (let i = 0; i < shadowSide; i++) {
				let low = Infinity;
				for (let d = -m; d <= m; d++) low = Math.min(low, H(c0 + i * m + d, r0 - m + r));
				rowMin[r * shadowSide + i] = low;
			}
		const pos = new Float32Array(shadowSide * shadowSide * 3);
		for (let j = 0; j < shadowSide; j++)
			for (let i = 0; i < shadowSide; i++) {
				let low = Infinity;
				for (let r = j * m; r <= j * m + 2 * m; r++) low = Math.min(low, rowMin[r * shadowSide + i]);
				local(e + i * SHADOW_STEP, n + j * SHADOW_STEP, low < lakeLevel - 0.15 ? low - LAKE_BED_DROP : low, pos, (j * shadowSide + i) * 3);
			}
		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(pos, 3).onUpload(freeAfterUpload));
		geom.setIndex(shadowIndices);
		geom.computeBoundingSphere();
		const mesh = new Mesh(geom, shadowMaterial);
		mesh.name = `terrain_${e / 1000}_${n / 1000}_shadow`;
		mesh.castShadow = true;
		group.add(mesh);
	};

	const chunks: Chunk[] = [];
	const levelCount = LEVEL_STEPS.length;
	const coarsest = levelCount - 1;
	const corner = new Float32Array(3);
	const full = 1000 / step;
	const tileNodes = full / TILES;
	const tileOf = (i: number, j: number) => Math.min(Math.floor(j / tileNodes), TILES - 1) * TILES + Math.min(Math.floor(i / tileNodes), TILES - 1);
	// Istogramma dello scarto per riquadro, a passi di 5 cm (fino a 200 m): per non ordinare migliaia di valori.
	const BINS = 4001;
	const hist = new Uint32Array(TILE_COUNT * BINS);
	const tileSize = new Uint32Array(TILE_COUNT);
	for (let n = area.n0; n < area.n1; n += 1000)
		for (let e = area.e0; e < area.e1; e += 1000) {
			const c0 = (e - area.e0) / step;
			const r0 = (n - area.n0) / step;

			const mat = new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
			// Il colore viene dall'ortofoto del km² (1 m/px) se è caricata, altrimenti dalla vista d'insieme.
			// Sopra si sovrappongono le finestre ad alta risoluzione attorno alla camera e, da molto
			// vicino, una grana fine che nasconde la sfocatura.
			const chunkOrigin = new Vector2(e - area.e0, n - area.n0);
			lit(mat, 'terrain', (shader) => {
				Object.assign(shader.uniforms, ortho.uniforms, { uChunk: { value: chunkOrigin } });
				shader.vertexShader = shader.vertexShader
					.replace('#include <common>', '#include <common>\nuniform vec2 uChunk;\nvarying vec2 vLv;')
					.replace('#include <uv_vertex>', '#include <uv_vertex>\nvLv = uChunk + uv * 1000.0;');
				shader.fragmentShader = shader.fragmentShader
					.replace('#include <common>', `#include <common>\nvarying vec2 vLv;\n${ORTHO_GLSL}`)
					.replace(
						'#include <map_fragment>',
						/* glsl */ `#include <map_fragment>
						#ifndef USE_MAP
							diffuseColor.rgb *= texture2D( uOverview, vLv / uAreaSize ).rgb;
						#endif
						diffuseColor.rgb = orthoDetail( diffuseColor.rgb, vLv, 0.0 );
						float grain = texture2D( uNoise, vLv * 0.83 ).r * 0.6 + texture2D( uNoise, vLv * 0.097 ).r * 0.4;
						diffuseColor.rgb *= 1.0 + ( grain - 0.5 ) * 0.4 * ( 1.0 - smoothstep( 6.0, 80.0, length( vViewPosition ) ) );`,
					);
			});

			// Errore di ogni livello in ogni riquadro: quantile dello scarto tra griglia piena e interpolazione
			// bilineare. Un riquadro piatto passa al livello grossolano molto prima di uno con una scarpata.
			const tileErrors = new Float32Array(TILE_COUNT * levelCount);
			let skirt = 0;
			LEVEL_STEPS.forEach((s, li) => {
				const m = s / step;
				if (m === 1) return;
				hist.fill(0);
				tileSize.fill(0);
				for (let j = 0; j <= full; j++) {
					const j0 = Math.min(Math.floor(j / m) * m, full - m);
					const ty = (j - j0) / m;
					for (let i = 0; i <= full; i++) {
						const i0 = Math.min(Math.floor(i / m) * m, full - m);
						const tx = (i - i0) / m;
						const v =
							(H(c0 + i0, r0 + j0) * (1 - tx) + H(c0 + i0 + m, r0 + j0) * tx) * (1 - ty) +
							(H(c0 + i0, r0 + j0 + m) * (1 - tx) + H(c0 + i0 + m, r0 + j0 + m) * tx) * ty;
						const err = Math.abs(v - H(c0 + i, r0 + j));
						const t = tileOf(i, j);
						hist[t * BINS + Math.min(Math.round(err * 20), BINS - 1)]++;
						tileSize[t]++;
						if (err > skirt) skirt = err;
					}
				}
				for (let t = 0; t < TILE_COUNT; t++) {
					const target = tileSize[t] * ERROR_QUANTILE;
					let acc = 0;
					let bin = 0;
					for (; bin < BINS - 1; bin++) {
						acc += hist[t * BINS + bin];
						if (acc >= target) break;
					}
					tileErrors[t * levelCount + li] = bin / 20;
				}
			});
			let worst = 0;
			for (let t = 0; t < TILE_COUNT; t++) worst = Math.max(worst, tileErrors[t * levelCount + coarsest]);

			// Ingombro del km² e di ogni riquadro dalle quote estreme, senza costruire la mesh fine.
			const low = new Float32Array(TILE_COUNT).fill(Infinity);
			const high = new Float32Array(TILE_COUNT).fill(-Infinity);
			for (let t = 0; t < TILE_COUNT; t++) {
				const i0 = (t % TILES) * tileNodes;
				const j0 = Math.floor(t / TILES) * tileNodes;
				// compresi i nodi sul confine, che contano per entrambi i riquadri
				for (let j = j0; j <= j0 + tileNodes; j++)
					for (let i = i0; i <= i0 + tileNodes; i++) {
						const height = H(c0 + i, r0 + j);
						if (height < low[t]) low[t] = height;
						if (height > high[t]) high[t] = height;
					}
			}
			const span = (e0: number, n0: number, size: number, lo: number, hi: number, out: Float32Array, at: number) => {
				out.fill(Infinity, at, at + 3).fill(-Infinity, at + 3, at + 6);
				for (const [de, dn] of [[0, 0], [size, 0], [0, size], [size, size]])
					for (const height of [lo < lakeLevel - 0.15 ? lo - LAKE_BED_DROP : lo, hi]) {
						local(e0 + de, n0 + dn, height, corner, 0);
						for (let c = 0; c < 3; c++) {
							out[at + c] = Math.min(out[at + c], corner[c]);
							out[at + 3 + c] = Math.max(out[at + 3 + c], corner[c]);
						}
					}
			};
			const tileBox = new Float32Array(TILE_COUNT * 6);
			const whole = new Float32Array(6).fill(Infinity, 0, 3).fill(-Infinity, 3, 6);
			for (let t = 0; t < TILE_COUNT; t++) {
				span(e + (t % TILES) * (1000 / TILES), n + Math.floor(t / TILES) * (1000 / TILES), 1000 / TILES, low[t], high[t], tileBox, t * 6);
				for (let c = 0; c < 3; c++) {
					whole[c] = Math.min(whole[c], tileBox[t * 6 + c]);
					whole[3 + c] = Math.max(whole[3 + c], tileBox[t * 6 + 3 + c]);
				}
			}

			const ch: Chunk = {
				e,
				n,
				mat,
				levels: LEVEL_STEPS.map(() => null),
				idle: LEVEL_STEPS.map(() => 0),
				// le skirt devono coprire anche gli scarti massimi, non solo il quantile
				skirt: skirt + 2,
				box: { min: new Vector3(whole[0], whole[1], whole[2]), max: new Vector3(whole[3], whole[4], whole[5]) },
				tileBox,
				tileErrors,
				worst,
				want: new Uint8Array(TILE_COUNT).fill(coarsest),
				shown: new Uint8Array(TILE_COUNT).fill(coarsest),
				coarse: true,
				dirty: false,
				map: null,
				mapState: 'none',
				mapIdle: 0,
				d: Infinity,
			};
			buildLevel(ch, coarsest);
			draw(ch);
			chunks.push(ch);
		}

	const closest = new Vector3();
	const lastCam = new Vector3(Infinity, 0, 0);
	const queue: { ch: Chunk; level: number }[] = [];
	const wanted = new Uint8Array(TILE_COUNT);
	// le copie che fanno ombra si costruiscono dopo l'avvio, dal km² più vicino: non devono ritardare il primo frame
	const shadowQueue = [...chunks];
	return {
		group,
		/**
		 * Sceglie il livello di ogni riquadro in base all'errore proiettato in pixel, costruisce i livelli
		 * che mancano e libera quelli che non servono più. Restituisce true se sono cambiate le ombre.
		 * @param viewportHeight altezza della vista in pixel CSS
		 * @param pixelRatio pixel fisici per pixel CSS: decide fin dove serve l'ortofoto a 1 m/px
		 */
		update(camera: PerspectiveCamera, viewportHeight: number, pixelRatio = 1, dt = 1 / 60) {
			const k = viewportHeight / (2 * Math.tan(MathUtils.degToRad(camera.fov) / 2));
			const cam = camera.position;
			// La vista d'insieme ha 2 m/px: l'ortofoto del km² serve finché un suo pixel ne copre più di uno a schermo.
			const mapRange = (1000 / ortho.overviewPxPerKm) * k * pixelRatio;
			let changed = false;
			queue.length = 0;
			for (const ch of chunks) {
				closest.copy(cam).clamp(ch.box.min, ch.box.max);
				const d = (ch.d = Math.max(closest.distanceTo(cam), 1));

				// Da lontano tutto il km² vuole il livello più grossolano: lo dice il suo riquadro peggiore
				// alla distanza del punto più vicino, senza guardare i riquadri uno per uno.
				if ((ch.worst * k) / d <= pixelError * HYSTERESIS) {
					if (!ch.coarse) {
						ch.want.fill(coarsest);
						ch.coarse = ch.dirty = true;
					}
				} else {
					ch.coarse = false;
					const box = ch.tileBox;
					const errors = ch.tileErrors;
					let coarse = coarsest;
					for (let t = 0; t < TILE_COUNT; t++) {
						const o = t * 6;
						const dx = Math.max(box[o] - cam.x, 0, cam.x - box[o + 3]);
						const dy = Math.max(box[o + 1] - cam.y, 0, cam.y - box[o + 4]);
						const dz = Math.max(box[o + 2] - cam.z, 0, cam.z - box[o + 5]);
						const reach = k / Math.max(Math.hypot(dx, dy, dz), 1);
						let want = 0;
						for (let l = coarsest; l > 0; l--)
							if (errors[t * levelCount + l] * reach <= pixelError * (l > ch.want[t] ? HYSTERESIS : 1)) {
								want = l;
								break;
							}
						wanted[t] = want;
						if (want < coarse) coarse = want;
					}
					// i livelli grossolani valgono per tutto il km²: il più fine tra quelli voluti
					coarse = Math.max(coarse, COARSE_FROM);
					for (let t = 0; t < TILE_COUNT; t++) {
						const want = wanted[t] < COARSE_FROM ? wanted[t] : coarse;
						if (want !== ch.want[t]) {
							ch.want[t] = want;
							ch.dirty = true;
						}
					}
				}
				if (ch.dirty) for (let l = 0; l < coarsest; l++) if (!ch.levels[l] && ch.want.includes(l)) queue.push({ ch, level: l });

				if (ch.mapState === 'none') {
					ch.mapIdle += dt;
					if (d < mapRange && ch.mapIdle >= 0) void loadMap(ch);
				} else if (d > mapRange * MAP_MARGIN) {
					ch.mapIdle += dt;
					if (ch.mapIdle > KEEP_SECONDS || ch.mapState === 'loading') dropMap(ch);
				} else ch.mapIdle = 0;
			}

			// prima i km² più vicini; dopo un salto (o al primo frame) tutto subito, per non vedere il terreno grossolano
			if (queue.length) {
				queue.sort((a, b) => a.ch.d - b.ch.d);
				const all = cam.distanceTo(lastCam) > JUMP;
				const start = performance.now();
				for (const { ch, level } of queue) {
					buildLevel(ch, level);
					if (!all && performance.now() - start > BUILD_BUDGET_MS) break;
				}
			}
			lastCam.copy(cam);

			if (shadowQueue.length) {
				const start = performance.now();
				do {
					let next = 0;
					for (let i = 1; i < shadowQueue.length; i++) if (shadowQueue[i].d < shadowQueue[next].d) next = i;
					buildShadow(shadowQueue.splice(next, 1)[0]);
				} while (shadowQueue.length && performance.now() - start < SHADOW_BUDGET_MS);
				changed = true;
			}

			for (const ch of chunks) {
				if (ch.dirty) {
					// ogni riquadro mostra il livello costruito più vicino a quello voluto, a parità il più fine
					for (let t = 0; t < TILE_COUNT; t++) {
						const want = ch.want[t];
						let level = want;
						for (let o = 1; !ch.levels[level]; o++) {
							if (ch.levels[want - o]) level = want - o;
							else if (ch.levels[want + o]) level = want + o;
						}
						ch.shown[t] = level;
					}
					// resta da rifare finché manca un livello voluto: quando arriva, i riquadri ci passano
					const waiting = ch.want.some((want) => !ch.levels[want]);
					draw(ch);
					ch.dirty = waiting;
				}
				for (let l = 0; l < coarsest; l++) {
					if (!ch.levels[l]) continue;
					if (ch.shown.includes(l) || ch.want.includes(l)) ch.idle[l] = 0;
					else if ((ch.idle[l] += dt) > KEEP_SECONDS) dropLevel(ch, l);
				}
			}
			return changed;
		},
		/** Per ogni km², il livello più fine che mostra. */
		get levels() {
			return chunks.map((c) => Math.min(...c.shown));
		},
		/** Per le misure: livelli costruiti, ortofoto dei km² in memoria, riquadri e triangoli mostrati per livello. */
		get stats() {
			let meshes = 0;
			let vertices = 0;
			let maps = 0;
			const tiles = LEVEL_STEPS.map(() => 0);
			for (const ch of chunks) {
				if (ch.map) maps++;
				for (const level of ch.levels) {
					if (!level) continue;
					meshes++;
					vertices += level.whole.geometry.attributes.position.count;
				}
				for (const level of ch.shown) tiles[level]++;
			}
			const triangles = tiles.reduce((sum, count, li) => sum + (count * 2 * (1000 / LEVEL_STEPS[li] / TILES) ** 2) / 1, 0);
			return { meshes, vertices, maps, tiles, triangles };
		},
	};
}
