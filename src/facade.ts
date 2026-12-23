import type { TilesRenderer } from '3d-tiles-renderer';
import {
	type BufferGeometry,
	Group,
	InstancedBufferAttribute,
	InstancedMesh,
	type Mesh,
	MeshStandardMaterial,
	type Object3D,
	type Sphere,
	type Vector3,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Lit } from './atmosphere';
import type { TileLod } from './buildingLod';
import modelsUrl from './models/facciata.glb?url';
import { buildingKey, cellCenter, cellHash, cellKind, FACADE, hasShutters, isFree, isModern, isRich, shopColor, shutterColor, type Wall, wallPoint } from './walls';

/**
 * Elementi veri sugli edifici vicini alla camera: cornici e davanzali, persiane, balconi, portoni,
 * vetrine con le tende da sole, cornicioni, marcapiani, pluviali e comignoli. I modelli sono fatti in
 * Blender (scripts/blender/modelli.py) e ripetuti con InstancedMesh.
 *
 * Lo shader degli edifici (src/buildingLod.ts) disegna sui muri le aperture, con la loro profondità.
 * Qui, sulle stesse celle (src/walls.ts), si posa quello che dal muro sporge: da lontano resta il
 * disegno, da vicino prende spessore, fa ombra e si vede contro il cielo.
 */
const BUILD_WITHIN = 170; // m dal tile: entro questa distanza si preparano i suoi elementi
const DROP_BEYOND = 330; // m dal tile: oltre, si liberano
const SHOW_WITHIN = 130; // m dal gruppo di elementi: fin dove si vedono i balconi; il resto si ferma prima (PARTS.reach)
const HYSTERESIS = 10; // m
const CHUNK = 60; // m: gli elementi di un tile si dividono in riquadri, ognuno si mostra e si scarta per conto suo
const SHUTTER_GAIN = 1.3; // le stecche del modello sono più scure del colore pieno dipinto dallo shader
const CORNICE_W = 1.4; // m: larghezza del tratto di cornicione modellato
const CORNICE_DEPTH = 0.39;
const BAND_DEPTH = 0.08; // sporgenza del marcapiano
const FLOWERS = [
	[0.62, 0.02, 0.03],
	[0.68, 0.1, 0.26],
	[0.72, 0.62, 0.6],
] as const;
const PARAPETS = [
	[0.6, 0.57, 0.5],
	[0.42, 0.42, 0.41],
	[0.5, 0.38, 0.24],
	[0.66, 0.65, 0.62],
] as const;

/**
 * Elementi del file dei modelli: se fanno ombra e fin dove si mostrano, in frazione della portata. Una
 * cornice larga dieci centimetri a 85 m è già sotto il pixel, un balcone si nota fino a 130: fermare
 * prima gli elementi piccoli dimezza i triangoli. L'ombra di quelli piccoli la calcola lo shader dei muri.
 */
const PARTS = {
	finestra: { shadow: false, reach: 0.6 },
	'finestra-ricca': { shadow: false, reach: 0.6 },
	porta: { shadow: false, reach: 0.6 },
	persiane: { shadow: false, reach: 0.8 },
	'persiane-porta': { shadow: false, reach: 0.8 },
	'persiane-chiuse': { shadow: false, reach: 0.6 },
	balcone: { shadow: true, reach: 1 },
	'balcone-moderno': { shadow: true, reach: 1 },
	portone: { shadow: false, reach: 0.8 },
	vetrina: { shadow: false, reach: 0.8 },
	tenda: { shadow: true, reach: 1 },
	fioriera: { shadow: false, reach: 0.4 },
	cornicione: { shadow: false, reach: 0.9 },
	marcapiano: { shadow: false, reach: 0.8 },
	pluviale: { shadow: false, reach: 0.6 },
	comignolo: { shadow: true, reach: 1.2 },
} as const;
type Part = keyof typeof PARTS;
const PART_NAMES = Object.keys(PARTS) as Part[];
/** Elementi con parti colorate dall'istanza: nei modelli le segna l'alfa del vertice. */
const TINTED: ReadonlySet<Part> = new Set<Part>(['persiane', 'persiane-porta', 'persiane-chiuse', 'balcone-moderno', 'vetrina', 'tenda', 'fioriera']);
const FLOATS = 19; // per istanza: matrice e colore

interface Chunk {
	meshes: { mesh: InstancedMesh; reach: number }[];
	sphere: Sphere;
}
interface TileFacade {
	chunks: Chunk[];
	instances: number;
}

export class Facades {
	/** Da mettere in scena: gli elementi sono già in coordinate della scena. */
	readonly group = new Group();
	readonly stats = { tiles: 0, instances: 0, ms: 0 };
	enabled = true;
	/** Ci sono tile vicini i cui elementi non sono ancora pronti (o i modelli stanno ancora arrivando). */
	pending = true;

	private tiles: TilesRenderer;
	private material: MeshStandardMaterial;
	private parts: Record<Part, BufferGeometry> | null = null;
	private built = new Map<Object3D, TileFacade>();
	private range: number;

	constructor(tiles: TilesRenderer, lit: Lit, { range = SHOW_WITHIN } = {}) {
		this.tiles = tiles;
		this.range = range;
		this.group.name = 'facades';
		// un solo materiale: il colore sta nei vertici dei modelli; quello dell'istanza vale solo dove l'alfa è a 1
		this.material = lit(new MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0 }), 'facade', (shader) => {
			shader.vertexShader = shader.vertexShader.replace(
				'#include <color_vertex>',
				`vColor = color;
#ifdef USE_INSTANCING_COLOR
	vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, color.a );
#endif`,
			);
		});
		void this.load();
		tiles.addEventListener('dispose-model', ({ scene }) => this.drop(scene));
	}

	private async load() {
		try {
			const gltf = await new GLTFLoader().loadAsync(modelsUrl);
			const parts = {} as Record<Part, BufferGeometry>;
			for (const name of PART_NAMES) {
				const mesh = gltf.scene.getObjectByName(name) as Mesh | undefined;
				if (!mesh?.geometry) throw new Error(`manca «${name}»`);
				mesh.geometry.deleteAttribute('uv');
				parts[name] = mesh.geometry;
			}
			this.parts = parts;
		} catch (err) {
			// senza modelli restano le facciate disegnate dallo shader
			console.warn('Elementi di facciata non caricati', err);
			this.pending = false;
		}
	}

	/** Prepara gli elementi dei tile vicini (uno per frame), mostra quelli a portata e libera i lontani. */
	update(cameraPos: Vector3) {
		const visible = this.enabled && this.tiles.group.visible;
		let changed = visible !== this.group.visible;
		this.group.visible = visible;
		if (!this.parts || !visible) return changed;
		let waiting = 0;
		let next: Object3D | undefined;
		let nextD = Math.min(BUILD_WITHIN, this.range + 40);
		for (const scene of this.tiles.group.children) {
			const lod = scene.userData.lod as TileLod | undefined;
			const sphere = scene.userData.sphere as Sphere | undefined;
			if (!lod || !sphere) continue;
			const d = Math.max(0, sphere.center.distanceTo(cameraPos) - sphere.radius);
			const tile = this.built.get(scene);
			if (!tile) {
				if (d < Math.min(BUILD_WITHIN, this.range + 40)) waiting++;
				if (lod.walls && d < nextD) {
					next = scene;
					nextD = d;
				}
				continue;
			}
			if (d > DROP_BEYOND) {
				this.drop(scene);
				continue;
			}
			// solo dove si vede il tile completo: il fondale non ha gli stessi muri
			const usable = lod.shown && scene.visible;
			for (const chunk of tile.chunks) {
				const cd = chunk.sphere.center.distanceTo(cameraPos) - chunk.sphere.radius;
				for (const { mesh, reach } of chunk.meshes) {
					const show = usable && cd < this.range * reach + (mesh.visible ? HYSTERESIS : -HYSTERESIS);
					if (mesh.castShadow && mesh.visible !== show) changed = true;
					mesh.visible = show;
				}
			}
		}
		if (next) this.build(next);
		this.pending = waiting > (next ? 1 : 0);
		return changed;
	}

	private drop(scene: Object3D) {
		const tile = this.built.get(scene);
		if (!tile) return;
		for (const chunk of tile.chunks)
			for (const { mesh } of chunk.meshes) {
				this.group.remove(mesh);
				mesh.dispose();
			}
		this.built.delete(scene);
		this.stats.tiles--;
		this.stats.instances -= tile.instances;
	}

	private build(scene: Object3D) {
		const t0 = performance.now();
		const lod = scene.userData.lod as TileLod;
		const lists = new Map<string, Partial<Record<Part, number[]>>>();
		let instances = 0;
		// colonne della matrice: x lungo il muro (verso opposto, perché la terna resti destra), y in alto, z verso fuori
		const put = (part: Part, x: number, y: number, z: number, ax: number, az: number, sx: number, sy: number, color?: readonly number[], gain = 1) => {
			const key = `${Math.floor(x / CHUNK)}/${Math.floor(z / CHUNK)}`;
			let list = lists.get(key);
			if (!list) lists.set(key, (list = {}));
			const [r, g, b] = color ?? [1, 1, 1];
			(list[part] ??= []).push(-ax * sx, 0, -az * sx, 0, 0, sy, 0, 0, az, 0, -ax, 0, x, y, z, 1, r * gain, g * gain, b * gain);
			instances++;
		};
		for (const wall of lod.walls!) this.dress(wall, put);
		for (const c of chimneys(lod.mesh, lod.bare)) put('comignolo', c.x, c.y, c.z, c.ax, c.az, c.scale, c.scale);

		const chunks: Chunk[] = [];
		for (const list of lists.values()) {
			const meshes: Chunk['meshes'] = [];
			let sphere: Sphere | null = null;
			for (const part of PART_NAMES) {
				const data = list[part];
				if (!data) continue;
				const count = data.length / FLOATS;
				const im = new InstancedMesh(this.parts![part], this.material, count);
				const matrices = im.instanceMatrix.array as Float32Array;
				const colors = TINTED.has(part) ? new Float32Array(count * 3) : null;
				for (let i = 0; i < count; i++) {
					for (let c = 0; c < 16; c++) matrices[i * 16 + c] = data[i * FLOATS + c];
					if (colors) for (let c = 0; c < 3; c++) colors[i * 3 + c] = data[i * FLOATS + 16 + c];
				}
				if (colors) im.instanceColor = new InstancedBufferAttribute(colors, 3);
				im.name = `facade_${part}`;
				im.matrixAutoUpdate = false;
				im.castShadow = PARTS[part].shadow;
				im.receiveShadow = true;
				im.visible = false;
				im.computeBoundingSphere();
				sphere = sphere ? sphere.union(im.boundingSphere!) : im.boundingSphere!.clone();
				this.group.add(im);
				meshes.push({ mesh: im, reach: PARTS[part].reach });
			}
			if (sphere) chunks.push({ meshes, sphere });
		}
		this.built.set(scene, { chunks, instances });
		this.stats.tiles++;
		this.stats.instances += instances;
		this.stats.ms += performance.now() - t0;
	}

	/** Gli elementi di un muro: uno o più per cella, poi le modanature che lo percorrono tutto. */
	private dress(wall: Wall, put: (part: Part, x: number, y: number, z: number, ax: number, az: number, sx: number, sy: number, color?: readonly number[], gain?: number) => void) {
		const { k, height, ax, az } = wall;
		const modern = isModern(k);
		const rich = isRich(k, height);
		const shutters = hasShutters(k);
		const at = (part: Part, u: number, y: number, sx = 1, sy = 1, color?: readonly number[], gain?: number) => {
			const [x, z] = wallPoint(wall, u);
			put(part, x, wall.base + y, z, ax, az, sx, sy, color, gain);
		};
		for (let cy = 0; cy < wall.floors; cy++) {
			const y = cy * FACADE.cellH + FACADE.center;
			for (let cx = 0; cx < wall.cols; cx++) {
				if (!wall.valid[cy * wall.cols + cx]) continue;
				const u = cellCenter(wall, cx);
				const r = cellHash(cx, cy, wall.key);
				const other = cellHash(cx + 101, cy, wall.key); // un secondo numero, che lo shader non usa
				switch (cellKind(cx, cy, k, height, wall.door)) {
					case 'portone':
						at('portone', u, y);
						break;
					case 'vetrina':
						at('vetrina', u, y, 1, 1, shopColor(k));
						if (other < 0.55) at('tenda', u, y, 1, 1, shopColor(k), 1.2);
						break;
					case 'balcone':
						if (modern) at('balcone-moderno', u, y, 1, 1, PARAPETS[(k >> 2) % PARAPETS.length]);
						else {
							at('porta', u, y);
							at('balcone', u, y);
							if (shutters) at('persiane-porta', u, y, 1, 1, shutterColor(k), SHUTTER_GAIN);
						}
						break;
					case 'finestra':
						if (modern) break; // tapparella e serramento sono nello shader
						at(rich ? 'finestra-ricca' : 'finestra', u, y);
						if (r < FACADE.closed) at('persiane-chiuse', u, y, 1, 1, shutterColor(k), SHUTTER_GAIN);
						else {
							if (shutters) at('persiane', u, y, 1, 1, shutterColor(k), SHUTTER_GAIN);
							if (cy > 0 && other < 0.13) at('fioriera', u, y, 1, 1, FLOWERS[Math.floor(other * 1000) % FLOWERS.length]);
						}
				}
			}
		}
		const width = wall.u1 - wall.u0;
		// un muro in comune con la casa accanto non ha né modanature né pluviali
		if (!wall.crown || !isFree(wall, (wall.u0 + wall.u1) / 2, wall.top - 0.5, 0.8)) return;
		if (rich) {
			// agli spigoli sporgenti le modanature proseguono di quanto sporgono, così si chiudono ad angolo
			const run = (depth: number): [number, number] => {
				const a = wall.u0 - (wall.corner[0] ? depth : 0);
				const b = wall.u1 + (wall.corner[1] ? depth : 0);
				return [(a + b) / 2, b - a];
			};
			const [mid, length] = run(BAND_DEPTH);
			if (wall.top > FACADE.cellH + 2) at('marcapiano', mid, FACADE.cellH, length);
			const [center, whole] = run(CORNICE_DEPTH);
			const n = Math.max(1, Math.round(whole / CORNICE_W));
			for (let i = 0; i < n; i++) at('cornicione', center + ((i + 0.5) / n - 0.5) * whole, wall.top, whole / n / CORNICE_W);
		}
		if (width > 9 && isFree(wall, wall.u0 + 0.3, 1, 1.2)) at('pluviale', wall.u0 + 0.09, -1, 1, wall.top + 1 - (rich ? 0.44 : 0.05)); // da sotto il terreno alla gronda
	}
}

/**
 * Comignoli: da uno a tre per edificio, sulle falde più grandi, verso il colmo. Il numero e il posto
 * vengono dal numero dell'edificio, quindi sono sempre gli stessi. Chiese e torri (`bare`) non ne hanno.
 */
function chimneys(mesh: Mesh, bare: ReadonlySet<string>) {
	const pos = mesh.geometry.attributes.position.array;
	const info = mesh.geometry.attributes.aInfo.array;
	const index = mesh.geometry.index!.array;
	const m = mesh.matrixWorld.elements;
	interface Slope {
		area: number;
		p: number[][];
		nx: number;
		nz: number;
	}
	const roofs = new Map<string, { k: number; total: number; slopes: Slope[] }>();
	for (let f = 0; f < index.length; f += 3) {
		if (info[index[f] * 4 + 3] + info[index[f + 1] * 4 + 3] + info[index[f + 2] * 4 + 3] < 3) continue; // muro
		const p = [0, 1, 2].map((c) => {
			const v = index[f + c] * 3;
			return [0, 1, 2].map((r) => m[r] * pos[v] + m[4 + r] * pos[v + 1] + m[8 + r] * pos[v + 2] + m[12 + r]);
		});
		const a = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
		const b = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
		const nx = a[1] * b[2] - a[2] * b[1];
		const ny = a[2] * b[0] - a[0] * b[2];
		const nz = a[0] * b[1] - a[1] * b[0];
		const length = Math.hypot(nx, ny, nz);
		const area = length / 2;
		const slope = Math.abs(ny) / Math.max(length, 1e-6);
		if (area < 9 || slope > 0.985 || slope < 0.6) continue; // tetti piani e falde troppo piccole o ripide
		const i = index[f] * 4;
		const k = Math.floor(info[i + 2] * 4096 + 0.5);
		const key = buildingKey(k, info[i]);
		if (bare.has(key)) continue;
		let roof = roofs.get(key);
		if (!roof) roofs.set(key, (roof = { k, total: 0, slopes: [] }));
		roof.total += area;
		roof.slopes.push({ area, p, nx: nx / length, nz: nz / length });
	}
	const out: { x: number; y: number; z: number; ax: number; az: number; scale: number }[] = [];
	for (const { k, total, slopes } of roofs.values()) {
		slopes.sort((a, b) => b.area - a.area);
		const count = Math.min(3, slopes.length, 1 + Math.floor(total / 160));
		for (let i = 0; i < count; i++) {
			const { p, nx, nz } = slopes[i];
			// verso il vertice più alto, ma dentro il triangolo: i pesi restano tutti positivi
			const high = p[0][1] > p[1][1] ? (p[0][1] > p[2][1] ? 0 : 2) : p[1][1] > p[2][1] ? 1 : 2;
			const r = cellHash(i, 7, k);
			const w = [0, 0, 0];
			w[high] = 0.52;
			w[(high + 1) % 3] = 0.48 * (0.3 + 0.4 * r);
			w[(high + 2) % 3] = 0.48 - w[(high + 1) % 3];
			const at = [0, 1, 2].map((c) => p[0][c] * w[0] + p[1][c] * w[1] + p[2][c] * w[2]);
			const run = Math.hypot(nx, nz) || 1; // allineato alla falda
			out.push({ x: at[0], y: at[1], z: at[2], ax: -nz / run, az: nx / run, scale: 0.85 + 0.35 * cellHash(i, 11, k) });
		}
	}
	return out;
}
