/**
 * Il lago nelle quote del terreno. In swissALTI3D la superficie di un lago è piatta (il Ceresio a 270.5 m,
 * con le rive che partono da circa 271.2 m): il terreno in una fascia stretta appena sotto il livello
 * dell'acqua di `src/cities.ts` è il fondale, e sopra il fondale sta la superficie d'acqua.
 *
 * Non basta «più in basso dell'acqua»: l'area di Lugano arriva al Lago Maggiore e al Piano di Magadino
 * (193–205 m) e alla valle della Tresa, e l'acqua del Ceresio li allagherebbe. La preparazione dei dati
 * (`markLake`) fa in modo che nella fascia resti solo il lago: i pochi nodi di un pendio che la attraversa
 * ne escono di qualche decimetro.
 */
export const LAKE_BED_TOP = 0.15; // m sotto il livello dell'acqua: da qui in su è riva
export const LAKE_BED_DEPTH = 0.45; // m sotto il livello dell'acqua: più in basso non è questo lago
const MIN_LAKE = 5000; // nodi: uno specchio più piccolo di 8 ettari dentro la fascia non è il lago
const CLEAR = 0.1; // m di cui un nodo esce dalla fascia; le quote scritte hanno passi di pochi centimetri

export const isLakeBed = (height: number, level: number) => height < level - LAKE_BED_TOP && height >= level - LAKE_BED_DEPTH;

/**
 * Lascia nella fascia del fondale solo il lago: gli specchi grandi di nodi contigui. Gli altri nodi della
 * fascia vanno appena sopra o appena sotto, dalla parte più vicina. Restituisce quanti ne ha spostati.
 */
export function markLake(heights: Float32Array, cols: number, rows: number, level: number): number {
	const IN = 1; // nella fascia, ancora da visitare
	const STRAY = 2; // nella fascia, ma non lago
	const LAKE = 3;
	const state = new Uint8Array(heights.length);
	for (let i = 0; i < heights.length; i++) if (isLakeBed(heights[i], level)) state[i] = IN;
	const group: number[] = [];
	for (let start = 0; start < heights.length; start++) {
		if (state[start] !== IN) continue;
		// lo specchio di cui fa parte il nodo: i nodi della fascia che si toccano, anche in diagonale
		group.length = 0;
		group.push(start);
		state[start] = STRAY;
		for (let k = 0; k < group.length; k++) {
			const i = group[k];
			const c = i % cols;
			const r = (i - c) / cols;
			for (let dr = -1; dr <= 1; dr++)
				for (let dc = -1; dc <= 1; dc++) {
					const j = i + dr * cols + dc;
					if (c + dc < 0 || c + dc >= cols || r + dr < 0 || r + dr >= rows || state[j] !== IN) continue;
					state[j] = STRAY;
					group.push(j);
				}
		}
		if (group.length >= MIN_LAKE) for (const i of group) state[i] = LAKE;
	}
	let moved = 0;
	const middle = level - (LAKE_BED_TOP + LAKE_BED_DEPTH) / 2;
	for (let i = 0; i < heights.length; i++) {
		if (state[i] !== STRAY) continue;
		heights[i] = heights[i] >= middle ? level - LAKE_BED_TOP + CLEAR : level - LAKE_BED_DEPTH - CLEAR;
		moved++;
	}
	return moved;
}
