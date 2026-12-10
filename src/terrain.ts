import {
	BufferAttribute,
	BufferGeometry,
	Group,
	MathUtils,
	Mesh,
	MeshStandardMaterial,
	type PerspectiveCamera,
	SRGBColorSpace,
	TextureLoader,
	Vector3,
	type WebGLRenderer,
} from 'three';
import type { GeoFrame } from './geo';

/**
 * Livelli di dettaglio del terreno: passo della griglia in metri (multipli del passo
 * dei dati, divisori di 1000). Per ogni km² e livello si calcola lo scarto di quota
 * rispetto alla griglia piena (quantile ERROR_QUANTILE); a ogni frame si sceglie il livello più
 * grossolano il cui errore, proiettato sullo schermo, resta sotto MAX_PIXEL_ERROR.
 */
const LEVEL_STEPS = [4, 8, 20, 40];
const MAX_PIXEL_ERROR = 2;
// Errore di un livello = questo quantile dello scarto di quota: il massimo è dominato da
// pochi punti (pareti di roccia, argini) e terrebbe interi km² al dettaglio pieno.
const ERROR_QUANTILE = 0.999;
const HYSTERESIS = 0.8; // per passare a un livello più grossolano serve un margine
const BASIS_SPACING = 50; // m, griglia di interpolazione della base locale

interface Chunk {
	meshes: Mesh[]; // uno per livello
	errors: number[]; // errore di quota (m) per livello, vedi ERROR_QUANTILE
	level: number;
	box: { min: Vector3; max: Vector3 };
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

export function buildTerrain(frame: GeoFrame, renderer: WebGLRenderer) {
	const { area, step, cols, rows } = frame.meta;
	const group = new Group();
	group.name = 'terrain';
	const loader = new TextureLoader();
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

	const chunks: Chunk[] = [];
	for (let n = area.n0; n < area.n1; n += 1000)
		for (let e = area.e0; e < area.e1; e += 1000) {
			const c0 = (e - area.e0) / step;
			const r0 = (n - area.n0) / step;
			const maxErrors: number[] = [];

			const mat = new MeshStandardMaterial({ color: 0x9aa58a, roughness: 1, metalness: 0 });
			loader.load(`data/ortho/${e / 1000}_${n / 1000}.jpg`, (tex) => {
				tex.colorSpace = SRGBColorSpace;
				tex.anisotropy = anisotropy;
				mat.map = tex;
				mat.color.set(0xffffff);
				mat.needsUpdate = true;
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
			// le skirt devono coprire anche gli scarti massimi, non solo il quantile
			const skirt = Math.max(...maxErrors) + 2;

			const meshes = LEVEL_STEPS.map((s, li) => {
				const k = 1000 / s;
				const m = s / step;
				const side = k + 1;
				const count = side * side + 4 * side;
				const pos = new Float32Array(count * 3);
				const nor = new Float32Array(count * 3);
				const uv = new Float32Array(count * 2);
				for (let j = 0; j < side; j++)
					for (let i = 0; i < side; i++) {
						const c = c0 + i * m;
						const r = r0 + j * m;
						const v = j * side + i;
						local(e + i * s, n + j * s, H(c, r), pos, v * 3);
						// normale dalla griglia piena: i livelli grossolani conservano il rilievo nella luce
						const dE = (H(c + 1, r) - H(c - 1, r)) / (2 * step);
						const dN = (H(c, r + 1) - H(c, r - 1)) / (2 * step);
						const len = Math.hypot(dE, 1, dN);
						nor[v * 3] = -dE / len;
						nor[v * 3 + 1] = 1 / len;
						nor[v * 3 + 2] = dN / len;
						uv[v * 2] = i / k;
						uv[v * 2 + 1] = j / k;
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
						pos[dst * 3 + 1] = pos[src * 3 + 1] - skirt;
						pos[dst * 3 + 2] = pos[src * 3 + 2];
						nor.copyWithin(dst * 3, src * 3, src * 3 + 3);
						uv.copyWithin(dst * 2, src * 2, src * 2 + 2);
					}
				});

				const geom = new BufferGeometry();
				geom.setAttribute('position', new BufferAttribute(pos, 3));
				geom.setAttribute('normal', new BufferAttribute(nor, 3));
				geom.setAttribute('uv', new BufferAttribute(uv, 2));
				geom.setIndex(indices[li]);
				geom.computeBoundingSphere();
				geom.computeBoundingBox();
				const mesh = new Mesh(geom, mat);
				mesh.name = `terrain_${e / 1000}_${n / 1000}_lod${li}`;
				mesh.receiveShadow = true;
				mesh.visible = li === LEVEL_STEPS.length - 1;
				group.add(mesh);
				return mesh;
			});

			const box = meshes[0].geometry.boundingBox!;
			chunks.push({ meshes, errors, level: LEVEL_STEPS.length - 1, box: { min: box.min.clone(), max: box.max.clone() } });
		}

	const closest = new Vector3();
	return {
		group,
		/** Sceglie il livello di ogni km² in base all'errore proiettato in pixel. */
		update(camera: PerspectiveCamera, viewportHeight: number) {
			const k = viewportHeight / (2 * Math.tan(MathUtils.degToRad(camera.fov) / 2));
			const cam = camera.position;
			for (const ch of chunks) {
				closest.copy(cam).clamp(ch.box.min, ch.box.max);
				const d = Math.max(closest.distanceTo(cam), 1);
				let level = 0;
				for (let l = LEVEL_STEPS.length - 1; l > 0; l--) {
					const limit = MAX_PIXEL_ERROR * (l > ch.level ? HYSTERESIS : 1);
					if ((ch.errors[l] * k) / d <= limit) {
						level = l;
						break;
					}
				}
				if (level !== ch.level) {
					ch.meshes[ch.level].visible = false;
					ch.meshes[level].visible = true;
					ch.level = level;
				}
			}
		},
		get levels() {
			return chunks.map((c) => c.level);
		},
	};
}
