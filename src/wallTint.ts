import { type BufferGeometry, Matrix4, Vector3 } from 'three';
import type { GeoFrame } from './geo';
import { ORIGIN_E, ORIGIN_N, TILE_PX, WMTS } from './ortho';

/**
 * Ortofoto e edifici: di quanto la foto è spostata sui tetti e, da lì, il colore dei muri.
 *
 * SWISSIMAGE non è rettificata sugli edifici: un punto a quota h sopra il suolo è disegnato
 * spostato di `lean * h`, in direzione opposta alla linea di volo. `lean` è un vettore in pianta,
 * nullo sotto l'aereo e sempre più lungo allontanandosene (fino a circa 0.5 m per metro di quota).
 * Il piede di una facciata rivolta verso l'aereo sta quindi al posto giusto e la sua gronda più
 * all'interno: tra i due, dentro l'impronta dell'edificio, la foto mostra la facciata.
 *
 * Per ogni tile di edifici:
 *  1. si stima `lean` cercando lo spostamento che meglio porta i bordi dei tetti del modello sui
 *     bordi dei tetti della foto (dentro il bordo il colore somiglia al tetto, fuori no); ogni
 *     edificio prende lo spostamento del tile, o un secondo se il tile sta a cavallo di due strisce
 *     di volo, o nessuno se non ci guadagna, e i vertici dei suoi tetti ricevono di quanto spostarsi
 *     per leggere la foto dove la foto li ha disegnati;
 *  2. sui muri rivolti verso l'aereo, se la striscia di facciata è larga almeno qualche pixel, si
 *     legge il colore in due o tre punti sotto la gronda;
 *  3. l'edificio che raccoglie abbastanza letture prende come colore dei muri la loro media, senza
 *     le più scure (finestre, ombre) e preferendo le facciate al sole. Gli altri tengono l'intonaco
 *     scelto a caso;
 *  4. sul terreno la foto mostra ancora il tetto, spostato: lo copre una lastra del colore del suolo
 *     attorno all'edificio.
 */
const Z = 27; // livello WMTS a 25 cm/px
const RES = 0.25;
const SPAN = TILE_PX * RES;
const MAX_LEAN = 0.5; // m per metro di quota: oltre non si cerca
const MARGIN = 18; // m attorno ai muri del tile in cui servono i pixel
const EDGE = 0.9; // m dentro e fuori dal bordo del tetto, per stimare lean
const ROOF = 3; // m dentro il bordo: tetto di sicuro
const FIT_SAMPLES = 600; // punti usati per la stima
const MIN_POINTS = 300; // punti lungo i muri sotto cui il tile si salta
const FIT_PER_BUILDING = 100; // punti per edificio usati per la stima
const MIN_OWN = 40; // punti (di quel campione) sotto cui un edificio segue il vicino
const MIN_OWN_FIT = 3; // guadagno minimo sui bordi di un edificio perché prenda uno spostamento
const MIN_FIT = 6; // guadagno medio (0..255) rispetto a nessuno spostamento, sotto cui la stima non vale
const MIN_STRIP = 2; // m: larghezza minima della striscia di facciata nella foto. Sotto, l'errore della stima
// (qualche decimetro sugli edifici bassi) basta a leggere le tegole al posto del muro
const FROM_EAVE = 0.6; // m: passo delle letture, a partire dal bordo del tetto nella foto
const FROM_FOOT = 0.95; // m: quanto restare lontani dal piede del muro
const SUN = [0.77, -0.64]; // direzione del sole in pianta (est, nord) al momento del volo: da sud-est
const SHADE_GAIN = 2; // una facciata in ombra nella foto è circa la metà più scura
const MIN_LUMA = 60; // sotto è una finestra o un'ombra
const MIN_HITS = 10; // letture per fidarsi
const AROUND = 1.5; // m fuori dal bordo del tetto nella foto: il suolo accanto all'edificio
const SLAB_EDGE = 8; // m: lato massimo dei triangoli della lastra a terra
const SLAB_LIFT = 0.15; // m sopra il terreno
const CACHE = 64; // tile in memoria: 260 kB l'uno

const cache = new Map<string, Promise<Uint8ClampedArray | null>>();
let ctx: CanvasRenderingContext2D | null = null;

async function load(col: number, row: number): Promise<Uint8ClampedArray | null> {
	try {
		const res = await fetch(`${WMTS}/${Z}/${col}/${row}.jpeg`);
		if (!res.ok) return null;
		const bitmap = await createImageBitmap(await res.blob());
		if (!ctx) {
			const canvas = document.createElement('canvas');
			canvas.width = canvas.height = TILE_PX;
			ctx = canvas.getContext('2d', { willReadFrequently: true })!;
		}
		ctx.drawImage(bitmap, 0, 0);
		bitmap.close();
		return ctx.getImageData(0, 0, TILE_PX, TILE_PX).data;
	} catch {
		return null;
	}
}

/** Pixel di un tile, con una piccola cache: i tile di edifici vicini leggono le stesse immagini. */
function pixels(col: number, row: number): Promise<Uint8ClampedArray | null> {
	const key = `${col}/${row}`;
	let p = cache.get(key);
	cache.delete(key);
	if (!p) {
		p = load(col, row);
		// un errore di rete non deve restare in cache
		void p.then((data) => !data && cache.delete(key));
	}
	cache.set(key, p);
	if (cache.size > CACHE) cache.delete(cache.keys().next().value!);
	return p;
}

/** Metri a cui corrisponde il valore massimo di `shift`. */
export const SHIFT_RANGE = 32;

export interface WallTints {
	/** Un vec4 a 8 bit per vertice (sRGB, alfa 255), a zero dove l'edificio non ha un colore. */
	colors: Uint8Array | null;
	/**
	 * Per ogni vertice di tetto, di quanto spostare (est, nord) il punto in cui legge l'ortofoto:
	 * interi a 16 bit, il massimo vale `SHIFT_RANGE` metri. `null` se lo spostamento non si è trovato.
	 */
	shift: Int16Array | null;
	/**
	 * Lastra a terra sotto i tetti, nel punto in cui la foto li disegna: triangoli nel sistema del mesh
	 * e un colore (sRGB, 8 bit) per vertice. `null` se il tile ha troppo pochi muri.
	 */
	ground: { position: Float32Array; color: Uint8Array } | null;
	/** Spostamento stimato della foto, in metri (est, nord) per metro di quota; `null` se non si è trovato. */
	lean: [number, number] | null;
	buildings: number;
	tinted: number;
}

/** Spostamento dei tetti e colori dei muri per il mesh completo di un tile di edifici. */
export async function wallTints(geometry: BufferGeometry, matrixWorld: Matrix4, frame: GeoFrame): Promise<WallTints> {
	const pos = geometry.attributes.position.array;
	const nor = geometry.attributes.normal;
	const lv = geometry.attributes.aLv.array;
	const info = geometry.attributes.aInfo.array;
	const index = geometry.index!.array;
	const vCount = lv.length / 2;
	const m = matrixWorld.elements;
	const { area } = frame.meta;

	// x e z della scena -> est e nord (affine: bastano tre punti)
	const o = frame.toLV95(0, 0);
	const px = frame.toLV95(1, 0);
	const pz = frame.toLV95(0, 1);

	// Punti lungo i muri: posizione (m dall'angolo dell'area), normale verso fuori, quota della
	// cima del muro sopra il terreno, edificio.
	const buildings = new Map<number, number>();
	const points: number[] = [];
	const owner: number[] = [];
	const tri = [0, 0, 0];
	const tmp = new Vector3();
	let e0 = Infinity;
	let e1 = -Infinity;
	let n0 = Infinity;
	let n1 = -Infinity;
	for (let f = 0; f < index.length; f += 3) {
		tri[0] = index[f];
		tri[1] = index[f + 1];
		tri[2] = index[f + 2];
		const i = tri[0];
		if (info[i * 4 + 3] + info[tri[1] * 4 + 3] + info[tri[2] * 4 + 3] > 0) continue; // tetto
		const base = info[i * 4];
		const height = info[i * 4 + 1];
		// solo i muri che partono in basso: abbaini e stacchi tra tetti guardano altri tetti
		let low = Infinity;
		let top = -Infinity;
		for (const v of tri) {
			const y = m[1] * pos[v * 3] + m[5] * pos[v * 3 + 1] + m[9] * pos[v * 3 + 2] + m[13];
			low = Math.min(low, y);
			top = Math.max(top, y);
		}
		if (low - base > height / 2) continue;

		// in pianta un muro è un segmento: i due vertici più lontani tra loro
		let a = 0;
		let b = 0;
		let length = 0;
		for (let s = 0; s < 3; s++) {
			const u = tri[s];
			const v = tri[(s + 1) % 3];
			const d = Math.hypot(lv[u * 2] - lv[v * 2], lv[u * 2 + 1] - lv[v * 2 + 1]);
			if (d > length) {
				length = d;
				a = u;
				b = v;
			}
		}
		if (length < 0.3) continue;
		const nx = nor.getX(i);
		const ny = nor.getY(i);
		const nz = nor.getZ(i);
		const wx = m[0] * nx + m[4] * ny + m[8] * nz;
		const wz = m[2] * nx + m[6] * ny + m[10] * nz;
		let ne = (px.e - o.e) * wx + (pz.e - o.e) * wz;
		let nn = (px.n - o.n) * wx + (pz.n - o.n) * wz;
		const nl = Math.hypot(ne, nn);
		if (nl < 0.5) continue;
		ne /= nl;
		nn /= nl;

		const id = info[i * 4 + 2];
		let building = buildings.get(id);
		if (building === undefined) buildings.set(id, (building = buildings.size));
		// la foto è rettificata sul terreno: conta la quota sopra il terreno, non sopra la base dell'edificio
		const me = area.e0 + (lv[a * 2] + lv[b * 2]) / 2;
		const mn = area.n0 + (lv[a * 2 + 1] + lv[b * 2 + 1]) / 2;
		const h = top - frame.toLocal(me, mn, frame.heightAt(me, mn), tmp).y;
		if (h < 3) continue;
		const count = Math.max(1, Math.round(length));
		for (let s = 0; s < count; s++) {
			const t = (s + 0.5) / count;
			const e = lv[a * 2] + (lv[b * 2] - lv[a * 2]) * t;
			const n = lv[a * 2 + 1] + (lv[b * 2 + 1] - lv[a * 2 + 1]) * t;
			points.push(e, n, ne, nn, h);
			owner.push(building);
			e0 = Math.min(e0, e);
			e1 = Math.max(e1, e);
			n0 = Math.min(n0, n);
			n1 = Math.max(n1, n);
		}
	}
	const result: WallTints = { colors: null, shift: null, ground: null, lean: null, buildings: buildings.size, tinted: 0 };
	if (owner.length < MIN_POINTS) return result; // troppo pochi muri per stimare lo spostamento

	// Pixel attorno ai muri del tile.
	const c0 = Math.floor((area.e0 + e0 - MARGIN - ORIGIN_E) / SPAN);
	const c1 = Math.floor((area.e0 + e1 + MARGIN - ORIGIN_E) / SPAN);
	const r0 = Math.floor((ORIGIN_N - area.n0 - n1 - MARGIN) / SPAN);
	const r1 = Math.floor((ORIGIN_N - area.n0 - n0 + MARGIN) / SPAN);
	const cols = c1 - c0 + 1;
	const rows = r1 - r0 + 1;
	const grid: (Uint8ClampedArray | null)[] = new Array(cols * rows).fill(null);
	const jobs: Promise<void>[] = [];
	for (let r = r0; r <= r1; r++)
		for (let c = c0; c <= c1; c++)
			jobs.push(
				pixels(c, r).then((data) => {
					grid[(r - r0) * cols + (c - c0)] = data;
				}),
			);
	await Promise.all(jobs);

	const rgb = [0, 0, 0];
	const read = (e: number, n: number) => {
		const fx = (area.e0 + e - ORIGIN_E) / SPAN - c0;
		const fy = (ORIGIN_N - area.n0 - n) / SPAN - r0;
		if (fx < 0 || fy < 0 || fx >= cols || fy >= rows) return false;
		const data = grid[Math.floor(fy) * cols + Math.floor(fx)];
		if (!data) return false;
		const p = (Math.floor((fy % 1) * TILE_PX) * TILE_PX + Math.floor((fx % 1) * TILE_PX)) * 4;
		rgb[0] = data[p];
		rgb[1] = data[p + 1];
		rgb[2] = data[p + 2];
		return true;
	};

	// Spostamento della foto per ogni edificio (est, nord, in metri per metro di quota): zero finché non si trova.
	const leanE = new Float32Array(buildings.size);
	const leanN = new Float32Array(buildings.size);
	const toY = frame.toLocal(area.e0 + (e0 + e1) / 2, area.n0 + (n0 + n1) / 2, 0, tmp).y; // quota LN02 -> y della scena, qui

	/**
	 * Lastra a terra per ogni tetto: i suoi triangoli, portati dove la foto li ha disegnati e posati sul
	 * terreno, con il colore del suolo attorno all'edificio. Copre il tetto che l'ortofoto stende sul
	 * terreno, che altrimenti si vede accanto agli edifici alti e sotto i tetti che sporgono dai muri.
	 */
	const ground = (): WallTints['ground'] => {
		// colore del suolo: letture appena fuori dal bordo del tetto nella foto, tolte quelle che somigliano
		// al tetto (lì c'è l'edificio accanto)
		const around: number[][] = Array.from({ length: buildings.size }, () => []);
		for (let s = 0; s < owner.length; s++) {
			const bi = owner[s];
			const e = points[s * 5] + leanE[bi] * points[s * 5 + 4];
			const n = points[s * 5 + 1] + leanN[bi] * points[s * 5 + 4];
			const ne = points[s * 5 + 2];
			const nn = points[s * 5 + 3];
			if (!read(e - ne * ROOF, n - nn * ROOF)) continue;
			const [r, g, b] = rgb;
			if (!read(e + ne * AROUND, n + nn * AROUND)) continue;
			if (Math.hypot(rgb[0] - r, rgb[1] - g, rgb[2] - b) < 40) continue;
			around[bi].push(0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2], rgb[0], rgb[1], rgb[2]);
		}
		const soil = new Uint8Array(buildings.size * 3);
		const rest = [0, 0, 0];
		let known = 0;
		around.forEach((h, bi) => {
			const count = h.length / 4;
			if (count < MIN_HITS) return;
			const order = Array.from({ length: count }, (_, k) => k).sort((x, y) => h[x * 4] - h[y * 4]);
			// la metà più chiara: le ombre le rimette la scena, che sulla lastra le proietta di nuovo
			const from = Math.floor(count * 0.5);
			const to = Math.max(from + 1, Math.floor(count * 0.9));
			for (let c = 0; c < 3; c++) {
				let sum = 0;
				for (let k = from; k < to; k++) sum += h[order[k] * 4 + 1 + c];
				soil[bi * 3 + c] = Math.max(1, sum / (to - from));
				rest[c] += soil[bi * 3 + c];
			}
			known++;
		});
		// chi non ha letture prende la media degli altri, o un grigio da selciato
		const fallback = known ? rest.map((v) => v / known) : [118, 116, 108];

		const inverse = new Matrix4().copy(matrixWorld).invert();
		const position: number[] = [];
		const color: number[] = [];
		const seen = new Set<string>();
		const shift = result.shift;
		const moved = (v: number, axis: number) => lv[v * 2 + axis] + (shift ? (shift[v * 2 + axis] / 32767) * SHIFT_RANGE : 0);
		const stack: number[] = [];
		for (let f = 0; f < index.length; f += 3) {
			const i = index[f];
			const j = index[f + 1];
			const k = index[f + 2];
			if (info[i * 4 + 3] + info[j * 4 + 3] + info[k * 4 + 3] < 3) continue; // non è tetto
			const q = [moved(i, 0), moved(i, 1), moved(j, 0), moved(j, 1), moved(k, 0), moved(k, 1)];
			if (Math.abs((q[2] - q[0]) * (q[5] - q[1]) - (q[4] - q[0]) * (q[3] - q[1])) < 0.1) continue; // quasi verticale
			// nei tile ogni triangolo compare due volte
			const key = [`${q[0].toFixed(1)},${q[1].toFixed(1)}`, `${q[2].toFixed(1)},${q[3].toFixed(1)}`, `${q[4].toFixed(1)},${q[5].toFixed(1)}`].sort().join(' ');
			if (seen.has(key)) continue;
			seen.add(key);
			const bi = buildings.get(info[i * 4 + 2]);
			const c = bi !== undefined && soil[bi * 3] ? soil.subarray(bi * 3, bi * 3 + 3) : fallback;
			// a pezzi piccoli, perché la lastra segua il terreno: si divide il lato più lungo finché serve
			stack.push(...q);
			while (stack.length) {
				const cn = stack.pop()!;
				const ce = stack.pop()!;
				const bn = stack.pop()!;
				const be = stack.pop()!;
				const an = stack.pop()!;
				const ae = stack.pop()!;
				const ab = Math.hypot(be - ae, bn - an);
				const bc = Math.hypot(ce - be, cn - bn);
				const ca = Math.hypot(ae - ce, an - cn);
				const longest = Math.max(ab, bc, ca);
				if (longest > SLAB_EDGE) {
					if (longest === ab) stack.push(ae, an, (ae + be) / 2, (an + bn) / 2, ce, cn, (ae + be) / 2, (an + bn) / 2, be, bn, ce, cn);
					else if (longest === bc) stack.push(ae, an, be, bn, (be + ce) / 2, (bn + cn) / 2, ae, an, (be + ce) / 2, (bn + cn) / 2, ce, cn);
					else stack.push(ae, an, be, bn, (ce + ae) / 2, (cn + an) / 2, (ce + ae) / 2, (cn + an) / 2, be, bn, ce, cn);
					continue;
				}
				for (const [e, n] of [
					[ae, an],
					[be, bn],
					[ce, cn],
				]) {
					frame.toLocal(area.e0 + e, area.n0 + n, frame.heightAt(area.e0 + e, area.n0 + n) + SLAB_LIFT, tmp).applyMatrix4(inverse);
					position.push(tmp.x, tmp.y, tmp.z);
					color.push(c[0], c[1], c[2]);
				}
			}
		}
		return position.length ? { position: new Float32Array(position), color: new Uint8Array(color) } : null;
	};

	const estimate = async () => {
		// 1. Spostamento della foto. Per un lean giusto il bordo del tetto del modello, alzato alla sua
		// quota e spostato, cade sul bordo del tetto nella foto: appena dentro il colore è quello del
		// tetto, appena fuori no.
		const score = (which: ArrayLike<number>, le: number, ln: number) => {
			let sum = 0;
			let count = 0;
			for (let k = 0; k < which.length; k++) {
				const s = which[k];
				const h = points[s * 5 + 4];
				const e = points[s * 5] + le * h;
				const n = points[s * 5 + 1] + ln * h;
				const ne = points[s * 5 + 2];
				const nn = points[s * 5 + 3];
				if (!read(e - ne * ROOF, n - nn * ROOF)) continue;
				const [r, g, b] = rgb;
				if (!read(e - ne * EDGE, n - nn * EDGE)) continue;
				const inside = Math.min(80, Math.hypot(rgb[0] - r, rgb[1] - g, rgb[2] - b));
				if (!read(e + ne * EDGE, n + nn * EDGE)) continue;
				sum += Math.min(80, Math.hypot(rgb[0] - r, rgb[1] - g, rgb[2] - b)) - inside;
				count++;
			}
			return count ? sum / count : -Infinity;
		};
		/** Cerca attorno a (ce, cn), a passi di 0.02, uno spostamento migliore. */
		const refine = (which: ArrayLike<number>, ce: number, cn: number): [number, number] => {
			let out: [number, number, number] = [ce, cn, score(which, ce, cn)];
			for (let dn = -0.06; dn <= 0.061; dn += 0.02)
				for (let de = -0.06; de <= 0.061; de += 0.02) {
					const s = score(which, ce + de, cn + dn);
					if (s > out[2]) out = [ce + de, cn + dn, s];
				}
			return [out[0], out[1]];
		};

		// Punteggio di ogni spostamento di una griglia larga, edificio per edificio (su un campione dei
		// suoi punti): la somma dice lo spostamento del tile, le righe quello che va meglio a ciascuno.
		const count = buildings.size;
		const members: number[][] = Array.from({ length: count }, () => []);
		for (let s = 0; s < owner.length; s++) members[owner[s]].push(s);
		const sample = members.map((all) => {
			const stride = Math.max(1, Math.floor(all.length / FIT_PER_BUILDING));
			return all.filter((_, k) => k % stride === 0);
		});
		const leans: number[] = [0, 0]; // il primo candidato è «nessuno spostamento»
		for (let dn = -MAX_LEAN; dn <= MAX_LEAN + 1e-9; dn += 0.08)
			for (let de = -MAX_LEAN; de <= MAX_LEAN + 1e-9; de += 0.08)
				if (Math.hypot(de, dn) <= MAX_LEAN + 1e-9) leans.push(de, dn);
		const candidates = leans.length / 2;
		const table = new Float32Array(count * candidates);
		let slice = performance.now();
		for (let bi = 0; bi < count; bi++) {
			for (let c = 0; c < candidates; c++) {
				const s = score(sample[bi], leans[c * 2], leans[c * 2 + 1]);
				table[bi * candidates + c] = Number.isFinite(s) ? s : 0;
			}
			// il conto è lungo: si lascia passare un frame ogni pochi millisecondi
			if (performance.now() - slice > 4) {
				await new Promise((resolve) => setTimeout(resolve));
				slice = performance.now();
			}
		}
		/** Candidato con la somma più alta sugli edifici dati, tra quelli lontani almeno `apart` da (fe, fn). */
		const mode = (which: number[], apart = 0, fe = 0, fn = 0) => {
			let best = -1;
			let bestSum = -Infinity;
			for (let c = 0; c < candidates; c++) {
				if (apart && Math.hypot(leans[c * 2] - fe, leans[c * 2 + 1] - fn) < apart) continue;
				let sum = 0;
				for (const bi of which) sum += table[bi * candidates + c] * sample[bi].length;
				if (sum > bestSum) {
					bestSum = sum;
					best = c;
				}
			}
			return best;
		};
		const everyone = Array.from({ length: count }, (_, bi) => bi);
		const points0 = everyone.reduce((sum, bi) => sum + sample[bi].length, 0);
		const sumAt = (c: number) => everyone.reduce((sum, bi) => sum + table[bi * candidates + c] * sample[bi].length, 0) / points0;
		const first = mode(everyone);
		// stima incerta, o foto quasi a piombo: in tutti e due i casi non c'è nulla da correggere né da leggere
		if (sumAt(first) - sumAt(0) < MIN_FIT) return;
		const stride = Math.max(1, Math.floor(owner.length / FIT_SAMPLES));
		const [le, ln] = refine(
			Array.from({ length: Math.ceil(owner.length / stride) }, (_, k) => k * stride),
			leans[first * 2],
			leans[first * 2 + 1],
		);
		result.lean = [le, ln];

		// Dove si uniscono due strisce di volo lo spostamento cambia di colpo, e un tile può stare a
		// cavallo. Gli edifici a cui va molto meglio uno spostamento lontano dal primo ne indicano un secondo.
		const modes: [number, number][] = [[le, ln]];
		const dissent = everyone.filter((bi) => {
			if (sample[bi].length < MIN_OWN) return false;
			const own = mode([bi]);
			return (
				Math.hypot(leans[own * 2] - le, leans[own * 2 + 1] - ln) > 0.15 &&
				table[bi * candidates + own] - score(sample[bi], le, ln) >= MIN_FIT
			);
		});
		if (dissent.length) {
			const second = mode(dissent, 0.15, le, ln);
			modes.push(refine(dissent.flatMap((bi) => sample[bi]), leans[second * 2], leans[second * 2 + 1]));
		}

		// Ogni edificio con abbastanza muri prende lo spostamento che allinea meglio i suoi bordi, e
		// nessuno se non c'è un guadagno rispetto a lasciarlo dov'è: una correzione sbagliata sposta il
		// tetto sul prato. Gli edifici piccoli seguono il vicino più prossimo che ha scelto.
		const centers = new Float32Array(count * 2);
		const decided: number[] = [];
		for (let bi = 0; bi < count; bi++) {
			for (const s of members[bi]) {
				centers[bi * 2] += points[s * 5] / members[bi].length;
				centers[bi * 2 + 1] += points[s * 5 + 1] / members[bi].length;
			}
			if (sample[bi].length < MIN_OWN) continue;
			decided.push(bi);
			let gain = MIN_OWN_FIT;
			for (const [me, mn] of modes) {
				const g = score(sample[bi], me, mn) - table[bi * candidates];
				if (g < gain) continue;
				gain = g;
				leanE[bi] = me;
				leanN[bi] = mn;
			}
		}
		for (let bi = 0; bi < count; bi++) {
			if (sample[bi].length >= MIN_OWN) continue;
			let near = -1;
			let nearD = Infinity;
			for (const other of decided) {
				const d = Math.hypot(centers[other * 2] - centers[bi * 2], centers[other * 2 + 1] - centers[bi * 2 + 1]);
				if (d < nearD) {
					nearD = d;
					near = other;
				}
			}
			if (near < 0) continue;
			leanE[bi] = leanE[near];
			leanN[bi] = leanN[near];
		}

		// 2. Tetti: ogni vertice legge la foto nel punto in cui la foto lo ha disegnato.
		const shift = new Int16Array(vCount * 2);
		for (let v = 0; v < vCount; v++) {
			if (info[v * 4 + 3] < 0.5) continue;
			const bi = buildings.get(info[v * 4 + 2]);
			if (bi === undefined || (!leanE[bi] && !leanN[bi])) continue;
			const y = m[1] * pos[v * 3] + m[5] * pos[v * 3 + 1] + m[9] * pos[v * 3 + 2] + m[13];
			const h = y - toY - frame.heightAt(area.e0 + lv[v * 2], area.n0 + lv[v * 2 + 1]);
			if (h <= 0) continue;
			const pack = (lean: number) => Math.round(Math.max(-1, Math.min(1, (lean * h) / SHIFT_RANGE)) * 32767);
			shift[v * 2] = pack(leanE[bi]);
			shift[v * 2 + 1] = pack(leanN[bi]);
		}
		result.shift = shift;

		// 3. Letture sulle facciate rivolte verso l'aereo. Nella foto la facciata sta tra il piede del muro
		// e il bordo del tetto spostato: si legge partendo dal bordo del tetto, perché il muro del modello
		// può essere la linea di gronda e allora il primo metro dentro l'impronta è ancora marciapiede.
		const lit: number[][] = Array.from({ length: buildings.size }, () => []);
		const shaded: number[][] = Array.from({ length: buildings.size }, () => []);
		for (let s = 0; s < owner.length; s++) {
			const h = points[s * 5 + 4];
			const ne = points[s * 5 + 2];
			const nn = points[s * 5 + 3];
			const le = leanE[owner[s]];
			const ln = leanN[owner[s]];
			const strip = -(le * ne + ln * nn) * h; // larghezza nella foto
			if (strip < MIN_STRIP) continue;
			const list = (ne * SUN[0] + nn * SUN[1] > 0.25 ? lit : shaded)[owner[s]];
			for (let v = FROM_EAVE, k = 0; k < 3 && strip - v >= FROM_FOOT; v += FROM_EAVE, k++) {
				const along = h * (1 - v / strip);
				if (!read(points[s * 5] + le * along, points[s * 5 + 1] + ln * along)) continue;
				const [r, g, b] = rgb;
				const luma = 0.3 * r + 0.59 * g + 0.11 * b;
				// né finestre e ombre nere, né le chiome davanti alla facciata
				if (luma < MIN_LUMA || (g > r + 6 && g > b + 6)) continue;
				list.push(luma, r, g, b);
			}
		}

		// 4. Colore dell'edificio: media delle letture tra il 40° e l'85° percentile di luminanza (sotto ci
		// sono persiane e ombre, sopra tende e riflessi). Contano le facciate al sole; se non ce ne sono,
		// quelle in ombra schiarite.
		const tint = new Uint8Array(buildings.size * 3);
		for (let bi = 0; bi < buildings.size; bi++) {
			const sunny = lit[bi].length >= MIN_HITS * 4;
			const h = sunny ? lit[bi] : shaded[bi];
			const count = h.length / 4;
			if (count < MIN_HITS) continue;
			const order = Array.from({ length: count }, (_, k) => k).sort((x, y) => h[x * 4] - h[y * 4]);
			const from = Math.floor(count * 0.4);
			const to = Math.max(from + 1, Math.floor(count * 0.85));
			let r = 0;
			let g = 0;
			let b = 0;
			for (let k = from; k < to; k++) {
				r += h[order[k] * 4 + 1];
				g += h[order[k] * 4 + 2];
				b += h[order[k] * 4 + 3];
			}
			const gain = Math.min(sunny ? 1 : SHADE_GAIN, (235 * (to - from)) / Math.max(r, g, b));
			tint.set([Math.max(1, (r * gain) / (to - from)), (g * gain) / (to - from), (b * gain) / (to - from)], bi * 3);
			result.tinted++;
		}
		if (!result.tinted) return;

		const out = new Uint8Array(vCount * 4);
		for (let v = 0; v < vCount; v++) {
			const bi = buildings.get(info[v * 4 + 2]);
			if (bi === undefined || !tint[bi * 3]) continue;
			out.set(tint.subarray(bi * 3, bi * 3 + 3), v * 4);
			out[v * 4 + 3] = 255;
		}
		result.colors = out;
	};
	await estimate();
	result.ground = ground();
	return result;
}
