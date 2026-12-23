import { BufferAttribute, type Mesh } from 'three';

/**
 * Muri degli edifici: dove stanno, che cosa c'è su ognuno e in quale punto.
 *
 * Ogni muro ha una griglia di celle (una finestra per cella, un piano per riga) centrata sulla sua
 * larghezza, così nessuna finestra finisce tagliata da uno spigolo. La griglia si calcola qui una volta
 * per tile e la usano in due: lo shader dei muri (src/buildingLod.ts), che la riceve in due attributi
 * per vertice e disegna le aperture, e src/facade.ts, che sulle stesse celle posa gli elementi veri.
 *
 * Che cosa c'è in una cella lo decidono regole fatte di soli numeri interi (il numero dell'edificio `k`,
 * da 0 a 4095, e riga e colonna): le stesse qui sotto in TypeScript e in GRID_GLSL.
 */
export const FACADE = {
	cellW: 2.8, // m
	cellH: 3.05, // m: un piano
	/** Centro dell'apertura, in altezza nella cella (m): è l'origine dei modelli di Blender. */
	center: 0.55 * 3.05,
	/** Mezza finestra (m). */
	hw: 0.21 * 2.8,
	hh: 0.25 * 3.05,
	/** Quota, dentro la cella, da cui parte la porta-finestra di un balcone (m). */
	doorLo: 0.03 * 3.05,
	/** Vetrina: mezza larghezza e quote dentro la cella (m). */
	shop: { hw: 0.44 * 2.8, lo: 0.1 * 3.05, hi: 0.84 * 3.05 },
	/** Portone: mezza larghezza e quota della cima (m). */
	entry: { hw: 0.72, hi: 2.62 },
	/** Quota di persiane (o tapparelle) chiuse. */
	closed: 0.24,
	/** Un piano ha le finestre se dal suo pavimento alla cima del muro c'è almeno questo (m). */
	storey: 2.75,
} as const;
const { cellW, cellH, center } = FACADE;

/** Colori delle persiane, lineari: verde, marrone, verde salvia, grigio azzurro, bordeaux scuro. */
export const SHUTTERS = [
	[0.045, 0.1, 0.06],
	[0.13, 0.075, 0.045],
	[0.17, 0.22, 0.17],
	[0.14, 0.18, 0.21],
	[0.13, 0.04, 0.035],
] as const;
/** Colori di insegne e tende da sole, lineari. */
export const SHOPS = [
	[0.36, 0.035, 0.03],
	[0.035, 0.13, 0.075],
	[0.03, 0.06, 0.17],
	[0.4, 0.24, 0.05],
	[0.07, 0.07, 0.075],
	[0.24, 0.05, 0.09],
] as const;

/** Numero casuale tra 0 e 1 di una cella: lo stesso di `bCell` nello shader. */
export function cellHash(cx: number, cy: number, key: number) {
	let h = (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(key, 83492791)) >>> 0;
	h ^= h >>> 13;
	h = Math.imul(h, 1540483477) >>> 0;
	h ^= h >>> 15;
	return (h & 65535) / 65536;
}
/** Condominio moderno: tapparelle, niente cornici di pietra, balconi con il parapetto pieno. Uno su quattro. */
export const isModern = (k: number) => k % 4 === 1;
/** Palazzo: cornicione, marcapiano e finestre con la cimasa. Due su tre tra gli altri, se alti almeno tre piani. */
export const isRich = (k: number, height: number) => !isModern(k) && k % 3 !== 1 && height > 9;
/** Persiane a battente: due edifici su tre, mai i moderni. */
export const hasShutters = (k: number) => !isModern(k) && k % 3 !== 0;
export const shutterColor = (k: number) => SHUTTERS[Math.floor(k / 4) % SHUTTERS.length];
/** Negozi al piano terra: tre edifici su sette, se alti almeno tre piani. */
export const hasShops = (k: number, height: number) => k % 7 >= 4 && height > 9;
export const shopColor = (k: number) => SHOPS[Math.floor(k / 7) % SHOPS.length];
/** Balconi: due edifici su cinque e tutti i moderni, se alti almeno due piani. */
export const hasBalconies = (k: number, height: number) => (isModern(k) || k % 5 < 2) && height > 7;

/**
 * Costruzioni che swisstopo distingue dalle case (OBJEKTART): chiese, cappelle, torri, mura, serbatoi, tettoie,
 * serre. Restano d'intonaco, senza finestre, negozi, cornici o comignoli.
 */
const BARE = new Set([
	'Sakrales Gebaeude', 'Sakraler Turm', 'Kapelle', 'Turm', 'Mauer gross',
	'Lagertank', 'Flugdach', 'Offenes Gebaeude', 'Treibhaus', 'Unterirdisches Gebaeude',
]);
/** Una "casa" che ha sia una torre sia delle mura entro questa distanza è l'ala di un castello (m). */
const CASTLE = 50;

/** I numeri (_BATCHID) degli edifici di un tile che devono restare spogli. */
export function bareBuildings(table: { count: number; getPropertyArray(key: string): unknown } | undefined) {
	const bare = new Set<number>();
	const column = <T>(key: string) => table?.getPropertyArray(key) as ArrayLike<T> | null | undefined;
	const kinds = column<string | null>('OBJEKTART');
	if (!table || !kinds) return bare;
	const lat = column<number>('Latitude');
	const lon = column<number>('Longitude');
	const towers: number[] = [];
	const ramparts: number[] = [];
	const houses: number[] = [];
	for (let i = 0; i < table.count; i++) {
		const kind = kinds[i]?.trim() ?? '';
		if (BARE.has(kind)) bare.add(i);
		else houses.push(i);
		if (kind === 'Turm') towers.push(i);
		if (kind === 'Mauer gross') ramparts.push(i);
	}
	if (!lat || !lon) return bare;
	const near = (i: number, others: number[]) =>
		others.some((j) => Math.hypot((lon[i] - lon[j]) * 111_320 * Math.cos((lat[i] * Math.PI) / 180), (lat[i] - lat[j]) * 111_200) < CASTLE);
	if (towers.length && ramparts.length) for (const i of houses) if (near(i, towers) && near(i, ramparts)) bare.add(i);
	return bare;
}
/** Un edificio di un tile: il suo numero casuale e la quota della base dei muri. */
export const buildingKey = (k: number, base: number) => `${k}/${base.toFixed(1)}`;

export type Cell = 'finestra' | 'balcone' | 'vetrina' | 'portone';
export function cellKind(cx: number, cy: number, k: number, height: number, door: number): Cell {
	if (cy === 0) return cx === door ? 'portone' : hasShops(k, height) ? 'vetrina' : 'finestra';
	return hasBalconies(k, height) && (cx + k) % (isModern(k) ? 2 : 3) === 0 ? 'balcone' : 'finestra';
}

const vec3 = (c: readonly number[]) => `vec3( ${c.map((v) => v.toFixed(4)).join(', ')} )`;
const table = (name: string, colors: readonly (readonly number[])[]) =>
	`const vec3 ${name}[ ${colors.length} ] = vec3[ ${colors.length} ]( ${colors.map(vec3).join(', ')} );`;

/** Le stesse regole per lo shader. Il mezzo in più tiene i resti lontani dai confini tra interi. */
export const GRID_GLSL = /* glsl */ `
${table('B_SHUTTERS', SHUTTERS)}
${table('B_SHOPS', SHOPS)}
float bCell( vec2 ci, float key ) {
	uint h = ( uint( int( ci.x ) ) * 73856093u ) ^ ( uint( int( ci.y ) ) * 19349663u ) ^ ( uint( int( key ) ) * 83492791u );
	h ^= h >> 13;
	h *= 1540483477u;
	h ^= h >> 15;
	return float( h & 65535u ) / 65536.0;
}
bool bModern( float k ) { return floor( mod( k + 0.5, 4.0 ) ) == 1.0; }
bool bRich( float k, float H ) { return ! bModern( k ) && floor( mod( k + 0.5, 3.0 ) ) != 1.0 && H > 9.0; }
bool bShutters( float k ) { return ! bModern( k ) && mod( k + 0.5, 3.0 ) > 1.0; }
bool bShops( float k, float H ) { return mod( k + 0.5, 7.0 ) > 4.0 && H > 9.0; }
bool bBalcony( vec2 ci, float k, float H ) {
	bool modern = bModern( k );
	return ci.y > 0.5 && H > 7.0 && ( modern || mod( k + 0.5, 5.0 ) < 2.0 ) && mod( ci.x + k + 0.5, modern ? 2.0 : 3.0 ) < 1.0;
}
vec3 bShutterColor( float k ) { return B_SHUTTERS[ int( mod( floor( ( k + 0.5 ) / 4.0 ), ${SHUTTERS.length.toFixed(1)} ) + 0.5 ) ]; }
vec3 bShopColor( float k ) { return B_SHOPS[ int( mod( floor( ( k + 0.5 ) / 7.0 ), ${SHOPS.length.toFixed(1)} ) + 0.5 ) ]; }
// una delle 96 celle del muro segnate come buone in quattro numeri da 24 bit
bool bValid( float index, vec4 cells ) {
	int i = int( index + 0.5 );
	uint bits = uint( cells[ i / 24 ] ); // esatto: con un mezzo in più, da 2^23 in su, si arrotonderebbe al numero dopo
	return ( ( bits >> uint( i % 24 ) ) & 1u ) == 1u;
}
`;

const MAX_COLS = 63; // sei bit
const BARE_DOOR = 62; // colonna del portone, con zero colonne: dice allo shader che l'edificio è spoglio
const CELLS = 96; // celle con un bit proprio: di solito bastano (dodici finestre per otto piani)
const PLANE_GAP = 0.08; // m: due triangoli sono dello stesso muro se i loro piani distano meno
const VERTICAL = 0.2; // un muro ha la normale quasi orizzontale
const SIDE_GAP = 0.15; // m di muro libero, almeno, ai due lati della griglia
const CORNER = 0.35; // m: due muri si toccano se le loro estremità distano meno

/** Quanto muro serve attorno al centro dell'apertura perché la cella si possa usare (m). */
const NEEDS: Record<Cell, { side: number; down: number; up: number }> = {
	finestra: { side: 1.3, down: FACADE.hh + 0.1, up: FACADE.hh + 0.2 },
	balcone: { side: 1.36, down: center + 0.15, up: FACADE.hh + 0.2 },
	vetrina: { side: 1.38, down: center - 0.05, up: 1.27 },
	portone: { side: 1.05, down: center + 0.2, up: 1.3 },
};
/** Quota del terreno davanti alla cella rispetto al suo pavimento: minima e massima (m). */
const GROUND: Record<Cell, [number, number]> = {
	finestra: [-Infinity, 0.7],
	balcone: [-Infinity, -0.4],
	vetrina: [-0.9, 0.45],
	portone: [-0.6, 0.45],
};
/** Quanto spazio libero serve davanti alla cella, fino al muro di fronte (m): un muro in comune con la casa accanto resta cieco. */
const CLEARANCE: Record<Cell, number> = { finestra: 1.2, balcone: 2.6, vetrina: 2.4, portone: 1.8 };
const FACING = 2.6; // m: oltre, un muro di fronte non disturba
const OVERLAP = 0.3; // m: due edifici accostati possono compenetrarsi di poco; una faccia più indietro è il retro dello stesso muro
const BINS = 48; // direzioni in cui si dividono i muri per cercare quelli di fronte

/** I muri di swissBUILDINGS3D scendono circa 3 m sotto il terreno: il pianterreno parte da dove il terreno li taglia. */
const LOW_SIDE = 0.25; // su un pendio, dalla parte bassa: la quota sotto cui sta un quarto dei muri

/** Un muro: triangoli complanari dello stesso edificio, nelle coordinate (lungo il muro, altezza sulla base). */
export interface Wall {
	k: number;
	height: number; // dell'edificio, dal pianterreno
	base: number; // quota del pianterreno dell'edificio
	lift: number; // di quanto il pianterreno sta sopra la base dei muri, che è interrata
	ax: number; // direzione lungo il muro, in pianta (x, z); la normale verso fuori è (az, -ax)
	az: number;
	d: number; // distanza del piano dall'origine lungo la normale
	u0: number; // estremi lungo il muro
	u1: number;
	bottom: number; // piede e cima del muro sulla base
	top: number;
	crown: boolean; // la cima è orizzontale da un capo all'altro: ci sta un cornicione
	corner: [boolean, boolean]; // a u0 e a u1 il muro gira verso l'interno: le modanature continuano oltre lo spigolo
	origin: number; // u della prima cella
	cols: number;
	floors: number;
	door: number; // colonna del portone, -1 se non c'è
	key: number; // per i numeri casuali delle celle: cambia da un muro all'altro dello stesso edificio
	valid: Uint8Array; // una cella per byte, riga per riga
	facing: { u0: number; u1: number; bottom: number; top: number; gap: number }[]; // muri di fronte a meno di FACING: tratto e quote (della scena) che coprono, distanza
	tris: number[]; // u, y per vertice
	verts: number[]; // indici dei vertici della geometria
}

export const cellCenter = (wall: Wall, cx: number) => wall.origin + (cx + 0.5) * cellW;
/** Punto del muro in coordinate della scena (x, z). */
export const wallPoint = (w: Wall, u: number, out = 0): [number, number] => [
	w.ax * u + w.az * (w.d + out),
	w.az * u - w.ax * (w.d + out),
];

/**
 * Trova i muri del livello completo di un tile, prepara le loro griglie e le scrive nella geometria:
 *  - aWall: distanza lungo il muro dalla prima cella, cima del muro, un numero da 24 bit (colonne,
 *    colonna del portone, numero casuale del muro, cima orizzontale), quota del pianterreno sulla base;
 *  - aCells: le celle buone.
 * `groundY` dà la quota del terreno: una porta non si apre sottoterra. `bare` elenca gli edifici senza
 * finestre (`buildingKey`).
 */
export function findWalls(mesh: Mesh, groundY: (x: number, z: number) => number, bare: ReadonlySet<string>): Wall[] {
	const walls = group(mesh);
	face(walls);
	const buildings = new Map<string, Wall[]>();
	for (const wall of walls) {
		const key = buildingKey(wall.k, wall.base);
		const list = buildings.get(key);
		if (list) list.push(wall);
		else buildings.set(key, [wall]);
	}
	for (const [key, list] of buildings) {
		settle(list, groundY);
		if (bare.has(key)) {
			for (const wall of list) wall.door = BARE_DOOR;
			continue;
		}
		list.sort((a, b) => b.u1 - b.u0 - (a.u1 - a.u0));
		let door = list[0].height > 5;
		for (const wall of list) {
			grid(wall);
			corners(wall, list);
			// il portone sta sul muro più lungo che ha posto, il più vicino possibile al centro
			if (door && wall.cols > 1) {
				const middle = (wall.cols - 1) / 2;
				const order = Array.from({ length: wall.cols }, (_, i) => i).sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
				const cx = order.find((c) => usable(wall, c, 0, 'portone', groundY));
				if (cx !== undefined) {
					wall.door = cx;
					door = false;
				}
			}
			for (let cy = 0; cy < wall.floors; cy++)
				for (let cx = 0; cx < wall.cols; cx++)
					if (usable(wall, cx, cy, cellKind(cx, cy, wall.k, wall.height, wall.door), groundY)) wall.valid[cy * wall.cols + cx] = 1;
		}
	}
	write(mesh, walls);
	return walls;
}

/** Per ogni muro cerca quelli che gli stanno davanti a poca distanza, rivolti verso di lui. */
function face(walls: Wall[]) {
	const bins: Wall[][] = Array.from({ length: BINS }, () => []);
	const bin = (w: Wall) => ((Math.round((Math.atan2(-w.ax, w.az) / (2 * Math.PI)) * BINS) % BINS) + BINS) % BINS;
	for (const wall of walls) if (wall.u1 - wall.u0 > 0.8) bins[bin(wall)].push(wall);
	for (const wall of walls) {
		const opposite = bin(wall) + BINS / 2;
		for (let i = -1; i <= 1; i++)
			for (const other of bins[(opposite + i + BINS) % BINS]) {
				if (other.ax * wall.ax + other.az * wall.az > -0.985) continue;
				// le estremità dell'altro muro nelle coordinate di questo
				const [x0, z0] = wallPoint(other, other.u0);
				const [x1, z1] = wallPoint(other, other.u1);
				const a = x0 * wall.ax + z0 * wall.az;
				const b = x1 * wall.ax + z1 * wall.az;
				const u0 = Math.min(a, b);
				const u1 = Math.max(a, b);
				if (u0 > wall.u1 - 0.3 || u1 < wall.u0 + 0.3) continue;
				const gap = ((x0 + x1) * wall.az - (z0 + z1) * wall.ax) / 2 - wall.d;
				if (gap > -OVERLAP && gap < FACING) wall.facing.push({ u0, u1, bottom: other.base + other.bottom, top: other.base + other.top, gap });
			}
	}
}

/** Davanti a questo punto del muro c'è posto per `need` metri? `y` è sul pianterreno. */
export const isFree = (wall: Wall, u: number, y: number, need: number) =>
	!wall.facing.some((o) => {
		const h = wall.base + y;
		return o.gap < need && u > o.u0 - 0.3 && u < o.u1 + 0.3 && h > o.bottom - 0.3 && h < o.top + 0.3;
	});

/** Porta le quote di un edificio sul suo pianterreno. */
function settle(building: Wall[], groundY: (x: number, z: number) => number) {
	let total = 0;
	const levels = building.map((wall) => {
		const [x, z] = wallPoint(wall, (wall.u0 + wall.u1) / 2, 0.6);
		const width = wall.u1 - wall.u0;
		total += width;
		return { y: groundY(x, z) - wall.base, width };
	});
	levels.sort((a, b) => a.y - b.y);
	let sum = 0;
	const level = levels.find((l) => (sum += l.width) >= total * LOW_SIDE) ?? levels[0];
	// un edificio che sta tutto sopra il terreno (una passerella, un tetto isolato) resta com'è
	const lift = Math.min(Math.max(0, level.y), building[0].height);
	for (const wall of building) {
		wall.lift = lift;
		wall.base += lift;
		wall.height -= lift;
		wall.bottom -= lift;
		wall.top -= lift;
		for (let i = 1; i < wall.tris.length; i += 2) wall.tris[i] -= lift;
	}
}

function grid(wall: Wall) {
	const width = wall.u1 - wall.u0;
	wall.cols = Math.min(MAX_COLS, Math.max(0, Math.floor((width - 2 * SIDE_GAP) / cellW)));
	wall.origin = (wall.u0 + wall.u1 - wall.cols * cellW) / 2;
	wall.floors = Math.max(0, Math.floor((wall.top - FACADE.storey) / cellH) + 1);
	wall.valid = new Uint8Array(wall.cols * wall.floors);
	const samples = Math.max(4, Math.ceil(width / 2));
	wall.crown = width > 3 && wall.top > 4 && wall.top - wall.bottom > 2.5; // non il bordo di una gronda
	for (let i = 0; i <= samples && wall.crown; i++) wall.crown = inside(wall, wall.u0 + 0.05 + ((width - 0.1) * i) / samples, wall.top - 0.12);
}

/** A ogni capo del muro: c'è un altro muro dello stesso edificio che riparte verso l'interno? */
function corners(wall: Wall, building: Wall[]) {
	for (const [end, u] of [wall.u0, wall.u1].entries()) {
		const [x, z] = wallPoint(wall, u);
		for (const other of building) {
			if (Math.abs(other.ax * wall.ax + other.az * wall.az) > 0.95) continue;
			for (const [v, far] of [
				[other.u0, other.u1],
				[other.u1, other.u0],
			]) {
				const [ox, oz] = wallPoint(other, v);
				if (Math.hypot(ox - x, oz - z) > CORNER) continue;
				const [fx, fz] = wallPoint(other, far);
				if ((fx - x) * wall.az - (fz - z) * wall.ax < 0) wall.corner[end] = true;
			}
		}
	}
}

function usable(wall: Wall, cx: number, cy: number, kind: Cell, groundY: (x: number, z: number) => number) {
	const need = NEEDS[kind];
	const u = cellCenter(wall, cx);
	const y = cy * cellH + center;
	if (!isFree(wall, u, y, CLEARANCE[kind])) return false;
	const [x, z] = wallPoint(wall, u, 0.6);
	const ground = groundY(x, z) - wall.base - cy * cellH;
	if (ground < GROUND[kind][0] || ground > GROUND[kind][1]) return false;
	return covers(wall, u - need.side, u + need.side, y - need.down, y + need.up);
}

function write(mesh: Mesh, walls: Wall[]) {
	const count = mesh.geometry.attributes.position.count;
	const aWall = new Float32Array(count * 4);
	const aCells = new Float32Array(count * 4);
	const bits = [0, 0, 0, 0];
	for (const wall of walls) {
		bits.fill(0);
		for (let i = 0; i < Math.min(CELLS, wall.valid.length); i++) if (wall.valid[i]) bits[Math.floor(i / 24)] += 2 ** (i % 24);
		const code = wall.cols + (wall.door + 1) * 64 + Math.floor(wall.key / 4096) * 4096 + (wall.crown ? 2 ** 23 : 0);
		for (let i = 0; i < wall.verts.length; i++) {
			const v = wall.verts[i];
			aWall[v * 4] = wall.tris[i * 2] - wall.origin;
			aWall[v * 4 + 1] = wall.top;
			aWall[v * 4 + 2] = code;
			aWall[v * 4 + 3] = wall.lift;
			aCells.set(bits, v * 4);
		}
	}
	mesh.geometry.setAttribute('aWall', new BufferAttribute(aWall, 4));
	mesh.geometry.setAttribute('aCells', new BufferAttribute(aCells, 4));
}

/** Ogni triangolo verticale va con quelli dello stesso edificio che hanno la stessa normale e lo stesso piano. */
function group(mesh: Mesh): Wall[] {
	const geometry = mesh.geometry;
	const pos = geometry.attributes.position.array;
	const nor = geometry.attributes.normal as BufferAttribute;
	const info = geometry.attributes.aInfo.array;
	const index = geometry.index!.array;
	const m = mesh.matrixWorld.elements;

	interface Facet {
		d: number;
		uy: number[];
		verts: number[];
	}
	const groups = new Map<string, { k: number; height: number; base: number; ax: number; az: number; facets: Facet[] }>();
	for (let f = 0; f < index.length; f += 3) {
		const i = index[f];
		if (info[i * 4 + 3] + info[index[f + 1] * 4 + 3] + info[index[f + 2] * 4 + 3] > 0) continue; // tetto
		const nx = nor.getX(i);
		const ny = nor.getY(i);
		const nz = nor.getZ(i);
		const wx = m[0] * nx + m[4] * ny + m[8] * nz;
		const wy = m[1] * nx + m[5] * ny + m[9] * nz;
		const wz = m[2] * nx + m[6] * ny + m[10] * nz;
		if (Math.abs(wy) > VERTICAL * Math.hypot(wx, wy, wz)) continue;
		// come vAlong nello shader
		let ax = -wz + 1e-4;
		let az = wx;
		const length = Math.hypot(ax, az);
		if (length < 1e-6) continue;
		ax /= length;
		az /= length;

		const k = Math.floor(info[i * 4 + 2] * 4096 + 0.5);
		const base = info[i * 4];
		const key = `${k}/${base.toFixed(1)}/${nor.array[i * 3]}/${nor.array[i * 3 + 1]}/${nor.array[i * 3 + 2]}`;
		let g = groups.get(key);
		if (!g) groups.set(key, (g = { k, height: info[i * 4 + 1], base, ax, az, facets: [] }));
		const facet: Facet = { d: 0, uy: [], verts: [] };
		for (let c = 0; c < 3; c++) {
			const v = index[f + c] * 3;
			const x = m[0] * pos[v] + m[4] * pos[v + 1] + m[8] * pos[v + 2] + m[12];
			const y = m[1] * pos[v] + m[5] * pos[v + 1] + m[9] * pos[v + 2] + m[13];
			const z = m[2] * pos[v] + m[6] * pos[v + 1] + m[10] * pos[v + 2] + m[14];
			facet.uy.push(x * g.ax + z * g.az, y - base);
			facet.verts.push(index[f + c]);
			facet.d += (x * g.az - z * g.ax) / 3;
		}
		g.facets.push(facet);
	}

	const out: Wall[] = [];
	for (const g of groups.values()) {
		g.facets.sort((p, q) => p.d - q.d);
		let wall: Wall | null = null;
		let last = -Infinity;
		for (const facet of g.facets) {
			if (!wall || facet.d - last > PLANE_GAP) {
				const seed = Math.floor(cellHash(Math.round(g.ax * 127), Math.round(facet.d * 4), g.k) * 2048);
				wall = {
					k: g.k, height: g.height, base: g.base, lift: 0, ax: g.ax, az: g.az, d: facet.d,
					u0: Infinity, u1: -Infinity, bottom: Infinity, top: 0, crown: false, corner: [false, false],
					origin: 0, cols: 0, floors: 0, door: -1, key: g.k + seed * 4096, valid: new Uint8Array(0), facing: [], tris: [], verts: [],
				};
				out.push(wall);
			}
			for (let c = 0; c < 6; c += 2) {
				wall.u0 = Math.min(wall.u0, facet.uy[c]);
				wall.u1 = Math.max(wall.u1, facet.uy[c]);
				wall.bottom = Math.min(wall.bottom, facet.uy[c + 1]);
				wall.top = Math.max(wall.top, facet.uy[c + 1]);
			}
			wall.tris.push(...facet.uy);
			wall.verts.push(...facet.verts);
			wall.d = facet.d; // il piano più esterno del gruppo
			last = facet.d;
		}
	}
	return out;
}

/** Il punto sta dentro uno dei triangoli del muro. */
function inside(wall: Wall, u: number, y: number) {
	const t = wall.tris;
	for (let i = 0; i < t.length; i += 6) {
		const e0 = (t[i + 2] - t[i]) * (y - t[i + 1]) - (t[i + 3] - t[i + 1]) * (u - t[i]);
		const e1 = (t[i + 4] - t[i + 2]) * (y - t[i + 3]) - (t[i + 5] - t[i + 3]) * (u - t[i + 2]);
		const e2 = (t[i] - t[i + 4]) * (y - t[i + 5]) - (t[i + 1] - t[i + 5]) * (u - t[i + 4]);
		if ((e0 >= -1e-3 && e1 >= -1e-3 && e2 >= -1e-3) || (e0 <= 1e-3 && e1 <= 1e-3 && e2 <= 1e-3)) return true;
	}
	return false;
}

/** Il rettangolo sta tutto dentro i triangoli del muro: lo si prova in una griglia di punti. */
function covers(wall: Wall, u0: number, u1: number, y0: number, y1: number) {
	if (u0 < wall.u0 - 0.01 || u1 > wall.u1 + 0.01 || y1 > wall.top + 0.01) return false;
	for (let a = 0; a <= 3; a++) for (let b = 0; b <= 3; b++) if (!inside(wall, u0 + ((u1 - u0) * a) / 3, y0 + ((y1 - y0) * b) / 3)) return false;
	return true;
}
