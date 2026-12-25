/**
 * Scarto dei livelli di dettaglio del terreno, km² per km²: quanto ogni griglia grossolana si allontana
 * da quella piena in ogni riquadro, e tra quali quote sta il riquadro. `src/terrain.ts` ci sceglie il
 * livello di ogni riquadro e ne ricava l'ingombro, senza costruire la mesh fine.
 *
 * Il conto legge tre volte tutti i nodi: 3 ms per km², più di un secondo per i 400 km² di Lugano, prima
 * del primo frame. Per questo lo fa la preparazione dei dati (`scripts/prepare-data.mjs` importa questo
 * file così com'è) e la pagina lo legge da `terrain.lod`; lo rifà da sé solo se il file manca o è stato
 * scritto con altri livelli.
 */

/** Passo delle griglie in metri: multipli del passo dei dati, divisori del lato di un riquadro. */
export const LEVEL_STEPS = [4, 8, 20, 40];
export const TILES = 5; // riquadri per lato in un km²
export const TILE_COUNT = TILES * TILES;
// Errore di un livello in un riquadro = questo quantile dello scarto di quota: il massimo è dominato
// da pochi punti (pareti di roccia, argini) e terrebbe il riquadro al dettaglio pieno fino a chilometri
// di distanza. Un riquadro ha 2601 nodi: se ne lasciano fuori una cinquantina.
export const ERROR_QUANTILE = 0.98;

/** Dove stanno i numeri di un km²: per riquadro lo scarto di ogni livello, poi le quote estreme, poi lo scarto massimo. */
export const LOD_ERRORS = 0;
export const LOD_LOW = TILE_COUNT * LEVEL_STEPS.length;
export const LOD_HIGH = LOD_LOW + TILE_COUNT;
export const LOD_WORST = LOD_HIGH + TILE_COUNT;
export const LOD_VALUES = LOD_WORST + 1;

interface Grid {
	area: { e0: number; e1: number; n0: number; n1: number };
	step: number;
	cols: number;
}

const kmCount = ({ area }: Grid) => ((area.e1 - area.e0) / 1000) * ((area.n1 - area.n0) / 1000);

// Istogramma dello scarto per riquadro, a passi di 5 cm (fino a 200 m): per non ordinare migliaia di valori.
const BINS = 4001;

/** I numeri di ogni km² dell'area, da sud-ovest e per righe (come i km² di `src/terrain.ts`). */
export function analyzeTerrain(heights: Float32Array, grid: Grid): Float32Array {
	const { area, step, cols } = grid;
	const levelCount = LEVEL_STEPS.length;
	const full = 1000 / step;
	const tileNodes = full / TILES;
	const out = new Float32Array(kmCount(grid) * LOD_VALUES);
	const hist = new Uint32Array(TILE_COUNT * BINS);
	const tileSize = new Uint32Array(TILE_COUNT);
	// riquadro di ogni nodo lungo un lato del km²: quello sul confine conta per il riquadro prima
	const tileOf = Uint8Array.from({ length: full + 1 }, (_, i) => Math.min(Math.floor(i / tileNodes), TILES - 1));
	let at = 0;
	for (let n = area.n0; n < area.n1; n += 1000)
		for (let e = area.e0; e < area.e1; e += 1000, at += LOD_VALUES) {
			const origin = ((n - area.n0) / step) * cols + (e - area.e0) / step;
			// Scarto tra la griglia piena e l'interpolazione bilineare di ogni livello: un riquadro piatto
			// passa al livello grossolano molto prima di uno con una scarpata.
			let worst = 0;
			for (let li = 0; li < levelCount; li++) {
				const m = LEVEL_STEPS[li] / step;
				if (m === 1) continue;
				hist.fill(0);
				tileSize.fill(0);
				for (let j = 0; j <= full; j++) {
					const j0 = Math.min(Math.floor(j / m) * m, full - m);
					const ty = (j - j0) / m;
					const south = origin + j0 * cols;
					const north = south + m * cols;
					const row = origin + j * cols;
					const tile = tileOf[j] * TILES;
					for (let i = 0; i <= full; i++) {
						const i0 = Math.min(Math.floor(i / m) * m, full - m);
						const tx = (i - i0) / m;
						const v =
							(heights[south + i0] * (1 - tx) + heights[south + i0 + m] * tx) * (1 - ty) +
							(heights[north + i0] * (1 - tx) + heights[north + i0 + m] * tx) * ty;
						const err = Math.abs(v - heights[row + i]);
						const t = tile + tileOf[i];
						hist[t * BINS + Math.min(Math.round(err * 20), BINS - 1)]++;
						tileSize[t]++;
						if (err > worst) worst = err;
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
					out[at + LOD_ERRORS + t * levelCount + li] = bin / 20;
				}
			}
			out[at + LOD_WORST] = worst;

			// Quote estreme di ogni riquadro, compresi i nodi sul confine, che contano per entrambi i riquadri.
			for (let t = 0; t < TILE_COUNT; t++) {
				const i0 = (t % TILES) * tileNodes;
				const j0 = Math.floor(t / TILES) * tileNodes;
				let low = Infinity;
				let high = -Infinity;
				for (let j = j0; j <= j0 + tileNodes; j++) {
					const row = origin + j * cols;
					for (let i = i0; i <= i0 + tileNodes; i++) {
						const height = heights[row + i];
						if (height < low) low = height;
						if (height > high) high = height;
					}
				}
				out[at + LOD_LOW + t] = low;
				out[at + LOD_HIGH + t] = high;
			}
		}
	return out;
}

/** In testa a `terrain.lod`: con che livelli è stato scritto. */
const header = () => Float32Array.of(LEVEL_STEPS.length, ...LEVEL_STEPS, TILES, ERROR_QUANTILE);

/** Contenuto di `terrain.lod`, ancora da comprimere con gzip. */
export function encodeLod(values: Float32Array): Uint8Array {
	const head = header();
	const out = new Float32Array(head.length + values.length);
	out.set(head);
	out.set(values, head.length);
	return new Uint8Array(out.buffer);
}

/** I numeri di `terrain.lod`; null se manca, o se è stato scritto per un'altra area o con altri livelli. */
export async function loadLod(request: Promise<Response>, grid: Grid): Promise<Float32Array | null> {
	try {
		const res = await request;
		if (!res.ok || !res.body) return null;
		const all = new Float32Array(await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
		const head = header();
		if (all.length !== head.length + kmCount(grid) * LOD_VALUES || head.some((value, i) => all[i] !== value)) return null;
		return all.subarray(head.length);
	} catch {
		return null;
	}
}
