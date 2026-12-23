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
 * dei dati, divisori di 1000). Per ogni km² e livello si calcola lo scarto di quota
 * rispetto alla griglia piena (quantile ERROR_QUANTILE); a ogni frame si sceglie il livello più
 * grossolano il cui errore, proiettato sullo schermo, resta sotto MAX_PIXEL_ERROR.
 *
 * All'avvio esiste solo il livello più grossolano di ogni km². Gli altri si costruiscono quando
 * servono, con un tempo massimo per frame, e si liberano dopo KEEP_SECONDS senza essere mostrati:
 * in memoria restano solo i livelli fini attorno alla camera. Lo stesso vale per l'ortofoto del
 * km² (1 m/px): da lontano basta la vista d'insieme di `Ortho`.
 */
const LEVEL_STEPS = [4, 8, 20, 40];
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
// Errore di un livello = questo quantile dello scarto di quota: il massimo è dominato da
// pochi punti (pareti di roccia, argini) e terrebbe interi km² al dettaglio pieno.
const ERROR_QUANTILE = 0.999;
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

interface Chunk {
	e: number; // angolo sud-ovest in LV95
	n: number;
	mat: MeshStandardMaterial;
	meshes: (Mesh | null)[]; // uno per livello, costruiti a richiesta
	idle: number[]; // secondi da quando il livello non è mostrato né voluto
	errors: number[]; // errore di quota (m) per livello, vedi ERROR_QUANTILE
	skirt: number;
	want: number; // livello scelto dall'errore in pixel
	level: number; // livello mostrato: il più vicino a `want` tra quelli già costruiti
	box: { min: Vector3; max: Vector3 };
	map: Texture | null; // ortofoto del km², a richiesta
	mapState: 'none' | 'loading' | 'ready';
	mapIdle: number;
	d: number; // distanza dalla camera all'ultimo aggiornamento
}

/** Dopo l'invio alla GPU la copia in memoria non serve più: il terreno non si legge mai dalla mesh. */
function freeAfterUpload(this: BufferAttribute) {
	(this as { array: unknown }).array = null;
}

/** Indici condivisi da tutti i km² di un livello: griglia + bordi verticali (skirt). */
function makeIndex(k: number) {
	const side = k + 1;
	const grid = side * side;
	const out: number[] = [];
	for (let j = 0; j < k; j++)
		for (let i = 0; i < k; i++) {
			const a = j * side + i;
			const b = a + 1;
			const c = a + side;
			const d = c + 1;
			// j cresce verso nord (-z): ordine antiorario visto dall'alto
			out.push(a, b, c, b, d, c);
		}
	// Skirt: per ogni bordo, una fascia verso il basso che copre le fessure tra
	// km² vicini a livelli diversi. Entrambi gli orientamenti, così si vede da ogni lato.
	const edges = [
		(t: number) => t, // sud: j = 0
		(t: number) => k * side + t, // nord: j = k
		(t: number) => t * side, // ovest: i = 0
		(t: number) => t * side + k, // est: i = k
	];
	edges.forEach((edge, ei) => {
		const base = grid + ei * side;
		for (let t = 0; t < k; t++) {
			const a = edge(t);
			const b = edge(t + 1);
			const c = base + t;
			const d = base + t + 1;
			out.push(a, b, c, b, d, c, a, c, b, b, c, d);
		}
	});
	const total = grid + 4 * side;
	return new BufferAttribute(total > 65535 ? new Uint32Array(out) : new Uint16Array(out), 1);
}

/** `lakeLevel`: quota dell'acqua; il terreno piatto appena sotto è il fondale (vedi LAKE_BED_DROP). */
export function buildTerrain(frame: GeoFrame, renderer: WebGLRenderer, lit: Lit, ortho: Ortho, lakeLevel = -Infinity, pixelError = MAX_PIXEL_ERROR) {
	const { area, step, cols, rows } = frame.meta;
	const group = new Group();
	group.name = 'terrain';
	const anisotropy = renderer.capabilities.getMaxAnisotropy();
	const h = frame.heights;
	const indices = LEVEL_STEPS.map((s) => makeIndex(1000 / s));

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

	/** Geometria di un livello di un km²: griglia più bordi abbassati (skirt). */
	const buildLevel = (ch: Chunk, li: number) => {
		const s = LEVEL_STEPS[li];
		const c0 = (ch.e - area.e0) / step;
		const r0 = (ch.n - area.n0) / step;
		const k = 1000 / s;
		const m = s / step;
		const side = k + 1;
		const count = side * side + 4 * side;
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
		// vertici dei bordi abbassati per le skirt
		const edgeIdx = [
			(t: number) => t,
			(t: number) => k * side + t,
			(t: number) => t * side,
			(t: number) => t * side + k,
		];
		edgeIdx.forEach((edge, ei) => {
			for (let t = 0; t < side; t++) {
				const src = edge(t);
				const dst = side * side + ei * side + t;
				pos[dst * 3] = pos[src * 3];
				pos[dst * 3 + 1] = pos[src * 3 + 1] - ch.skirt;
				pos[dst * 3 + 2] = pos[src * 3 + 2];
				nor.copyWithin(dst * 3, src * 3, src * 3 + 3);
				uv.copyWithin(dst * 2, src * 2, src * 2 + 2);
			}
		});

		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(pos, 3).onUpload(freeAfterUpload));
		geom.setAttribute('normal', new BufferAttribute(nor, 3, true).onUpload(freeAfterUpload));
		geom.setAttribute('uv', new BufferAttribute(uv, 2, true).onUpload(freeAfterUpload));
		geom.setIndex(indices[li]);
		geom.computeBoundingSphere();
		const mesh = new Mesh(geom, ch.mat);
		mesh.name = `terrain_${ch.e / 1000}_${ch.n / 1000}_lod${li}`;
		mesh.castShadow = false; // l'ombra la fa la copia grossolana, vedi SHADOW_STEP
		mesh.receiveShadow = true;
		mesh.visible = false;
		group.add(mesh);
		ch.meshes[li] = mesh;
		ch.idle[li] = 0;
	};

	const dropLevel = (ch: Chunk, li: number) => {
		const mesh = ch.meshes[li]!;
		group.remove(mesh);
		// l'indice è condiviso da tutti i km² del livello: dispose() lo lascia alla GPU finché serve ad altri
		mesh.geometry.dispose();
		ch.meshes[li] = null;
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
	const coarsest = LEVEL_STEPS.length - 1;
	const corner = new Float32Array(3);
	for (let n = area.n0; n < area.n1; n += 1000)
		for (let e = area.e0; e < area.e1; e += 1000) {
			const c0 = (e - area.e0) / step;
			const r0 = (n - area.n0) / step;
			const maxErrors: number[] = [];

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

			// Errore di ogni livello: quantile dello scarto tra griglia piena e interpolazione bilineare.
			// Istogramma a passi di 5 cm (fino a 200 m), per non ordinare 63 mila valori.
			const full = 1000 / step;
			const hist = new Uint32Array(4001);
			const errors = LEVEL_STEPS.map((s) => {
				const m = s / step;
				if (m === 1) return 0;
				hist.fill(0);
				let max = 0;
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
						hist[Math.min(Math.round(err * 20), 4000)]++;
						max = Math.max(max, err);
					}
				}
				maxErrors.push(max);
				const target = (full + 1) * (full + 1) * ERROR_QUANTILE;
				let acc = 0;
				for (let bin = 0; bin < hist.length; bin++) {
					acc += hist[bin];
					if (acc >= target) return bin / 20;
				}
				return max;
			});

			// Ingombro del km² dalle quote estreme, senza costruire la mesh fine.
			let lo = Infinity;
			let hi = -Infinity;
			for (let j = 0; j <= full; j++)
				for (let i = 0; i <= full; i++) {
					const height = H(c0 + i, r0 + j);
					if (height < lo) lo = height;
					if (height > hi) hi = height;
				}
			if (lo < lakeLevel - 0.15) lo -= LAKE_BED_DROP;
			const min = new Vector3(Infinity, Infinity, Infinity);
			const max = new Vector3(-Infinity, -Infinity, -Infinity);
			for (const [de, dn] of [[0, 0], [1000, 0], [0, 1000], [1000, 1000]])
				for (const height of [lo, hi]) {
					local(e + de, n + dn, height, corner, 0);
					min.set(Math.min(min.x, corner[0]), Math.min(min.y, corner[1]), Math.min(min.z, corner[2]));
					max.set(Math.max(max.x, corner[0]), Math.max(max.y, corner[1]), Math.max(max.z, corner[2]));
				}

			const ch: Chunk = {
				e,
				n,
				mat,
				meshes: LEVEL_STEPS.map(() => null),
				idle: LEVEL_STEPS.map(() => 0),
				errors,
				// le skirt devono coprire anche gli scarti massimi, non solo il quantile
				skirt: Math.max(...maxErrors) + 2,
				want: coarsest,
				level: coarsest,
				box: { min, max },
				map: null,
				mapState: 'none',
				mapIdle: 0,
				d: Infinity,
			};
			buildLevel(ch, coarsest);
			ch.meshes[coarsest]!.visible = true;
			chunks.push(ch);
		}

	const closest = new Vector3();
	const lastCam = new Vector3(Infinity, 0, 0);
	const queue: Chunk[] = [];
	// le copie che fanno ombra si costruiscono dopo l'avvio, dal km² più vicino: non devono ritardare il primo frame
	const shadowQueue = [...chunks];
	return {
		group,
		/**
		 * Sceglie il livello di ogni km² in base all'errore proiettato in pixel, costruisce quelli che
		 * mancano e libera quelli che non servono più.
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
				let want = 0;
				for (let l = coarsest; l > 0; l--) {
					const limit = pixelError * (l > ch.want ? HYSTERESIS : 1);
					if ((ch.errors[l] * k) / d <= limit) {
						want = l;
						break;
					}
				}
				ch.want = want;
				if (!ch.meshes[want]) queue.push(ch);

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
				queue.sort((a, b) => a.d - b.d);
				const all = cam.distanceTo(lastCam) > JUMP;
				const start = performance.now();
				for (const ch of queue) {
					buildLevel(ch, ch.want);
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
				// si mostra il livello costruito più vicino a quello voluto, a parità il più fine
				let level = ch.want;
				for (let o = 1; !ch.meshes[level]; o++) {
					if (ch.meshes[ch.want - o]) level = ch.want - o;
					else if (ch.meshes[ch.want + o]) level = ch.want + o;
				}
				if (level !== ch.level) {
					changed = true;
					const old = ch.meshes[ch.level];
					if (old) old.visible = false;
					ch.meshes[level]!.visible = true;
					ch.level = level;
				}
				for (let l = 0; l < coarsest; l++) {
					if (!ch.meshes[l]) continue;
					if (l === level || l === ch.want) ch.idle[l] = 0;
					else if ((ch.idle[l] += dt) > KEEP_SECONDS) dropLevel(ch, l);
				}
			}
			return changed;
		},
		get levels() {
			return chunks.map((c) => c.level);
		},
		/** Per le misure: livelli costruiti e ortofoto dei km² in memoria. */
		get stats() {
			let meshes = 0;
			let vertices = 0;
			let maps = 0;
			for (const ch of chunks) {
				if (ch.map) maps++;
				ch.meshes.forEach((m) => {
					if (!m) return;
					meshes++;
					vertices += m.geometry.attributes.position.count;
				});
			}
			return { meshes, vertices, maps };
		},
	};
}
