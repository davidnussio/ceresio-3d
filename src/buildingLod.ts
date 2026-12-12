import type { TilesRenderer } from '3d-tiles-renderer';
import { MeshoptSimplifier } from 'meshoptimizer';
import {
	BufferAttribute,
	BufferGeometry,
	DoubleSide,
	Matrix3,
	Matrix4,
	Mesh,
	MeshStandardMaterial,
	type Object3D,
	type Sphere,
	Vector3,
} from 'three';
import type { Lit } from './atmosphere';
import type { GeoFrame } from './geo';
import { ORTHO_GLSL, type Ortho } from './ortho';
import { SHIFT_RANGE, wallTints } from './wallTint';

/**
 * Livelli di dettaglio per gli edifici. Il tileset swisstopo ha un solo livello
 * (solo foglie, errore geometrico 0), quindi le versioni semplificate si generano
 * qui con meshoptimizer, solo per i tile che servono e con un budget per frame.
 *
 * L'errore massimo di ogni livello vale circa un pixel alla distanza in cui entra.
 *
 * Memoria: i livelli semplificati stanno solo sulla GPU (la copia in memoria si libera dopo l'invio).
 * Il livello completo resta in memoria, perché serve alle collisioni e a generare gli altri, ma
 * lascia la GPU quando non è mostrato da RELEASE_SECONDS: three.js lo rimanda da solo se torna visibile.
 */
const LEVELS = [
	{ from: 0, error: 0 }, // completo
	{ from: 700, error: 1 },
	{ from: 2000, error: 4 },
];
const HIDE_BEYOND = 7000; // m: oltre, la foschia li copre comunque
const IDENTITY = new Matrix4();
const HYSTERESIS = 60; // m, per non alternare livelli al confine
const BUDGET_MS = 5; // tempo massimo di semplificazione per frame
const RELEASE_SECONDS = 10; // dopo quanto il livello completo non mostrato lascia la GPU
const GROUND_BIAS = 0.6; // m: di quanto la lastra a terra viene avvicinata alla camera, per stare davanti al terreno
const TINT_WITHIN = 700; // m: entro questa distanza si allinea l'ortofoto ai tetti e si cerca il colore dei muri
const ROOF_UP = 0.3; // una faccia è "tetto" se la normale punta in alto più di così

/**
 * Griglia delle finestre dipinte sui muri, e regole che decidono che cosa c'è in ogni cella. Le usano
 * lo shader qui sotto e src/facade.ts, che sulle stesse celle posa cornici, persiane e balconi veri:
 * le due parti devono arrivare alle stesse risposte, quindi le regole usano solo numeri interi
 * (il numero dell'edificio `k`, da 0 a 4095, e riga e colonna della cella), esatti anche a 32 bit.
 */
export const FACADE = {
	cellW: 2.8, // m
	cellH: 3.05, // m: un piano
	/** Apertura della finestra, in frazioni della cella. */
	lo: [0.29, 0.3],
	hi: [0.71, 0.8],
	/** Da dove parte, in altezza, la porta-finestra di un balcone. */
	doorLo: 0.03,
	/** Sotto la gronda resta almeno questo, in metri, sopra l'ultimo piano con finestre. */
	eave: 0.4,
	/** Quota di persiane (o tapparelle) chiuse. */
	closed: 0.24,
} as const;

/** Numero casuale tra 0 e 1 di una cella della facciata: lo stesso di `bCell` nello shader. */
export function cellHash(cx: number, cy: number, k: number) {
	let h = (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(k, 83492791)) >>> 0;
	h ^= h >>> 13;
	h = Math.imul(h, 1540483477) >>> 0;
	h ^= h >>> 15;
	return (h & 65535) / 65536;
}
/** Vetrina al piano terra: tre edifici su sette, se alti almeno tre piani. */
export const isShop = (cy: number, k: number, height: number) => cy === 0 && k % 7 >= 4 && height > 9;
/** Colore delle persiane dell'edificio, lineare: verde o marrone. */
export const shutterColor = (k: number): [number, number, number] => (k % 4 >= 2 ? [0.13, 0.075, 0.045] : [0.045, 0.1, 0.06]);
/** L'edificio ha balconi: due su cinque, se alti almeno due piani. */
export const hasBalconies = (k: number, height: number) => k % 5 < 2 && height > 7;
/** La cella è una porta-finestra con balcone: una colonna su tre, dal primo piano in su. */
export const isBalcony = (cx: number, cy: number, k: number, height: number) =>
	cy >= 1 && hasBalconies(k, height) && (((cx + k) % 3) + 3) % 3 === 0;

export interface TileLod {
	scene: Object3D;
	meshes: (Mesh | null)[]; // uno per livello
	level: number;
	hidden0: number; // secondi da quando il livello completo non è mostrato
	onGpu0: boolean; // il livello completo è (o sta per essere) sulla GPU
	tint: 'todo' | 'busy' | 'done'; // colore dei muri dall'ortofoto, solo sul livello completo
	slab: Mesh | null; // lastra a terra che copre il tetto steso sul terreno dall'ortofoto, con il livello completo
	// dati per la semplificazione, liberati quando tutti i livelli sono pronti
	positions: Float32Array | null;
	indices: Uint32Array | null;
	lv: Float32Array | null;
	info: Float32Array | null;
	up: Vector3; // "alto" nel sistema del tile
}

/**
 * Aspetto degli edifici, calcolato nello shader da due attributi per vertice:
 *  - aLv: coordinata LV95 (m dall'angolo sud-ovest dell'area), per leggere l'ortofoto;
 *  - aInfo: quota della base dell'edificio, altezza, numero casuale per edificio, tetto (1) o muro (0).
 *
 *  - aTint: colore dei muri letto dall'ortofoto (src/wallTint.ts), solo sul livello completo dei tile
 *    vicini e solo per gli edifici che ne hanno uno; dove manca l'attributo vale zero.
 *  - aShift: di quanto spostare il punto in cui un vertice di tetto legge l'ortofoto, che sugli edifici
 *    non è rettificata (src/wallTint.ts); anche questo solo sul livello completo dei tile vicini.
 *
 * I tetti prendono il colore dalla foto aerea. I muri hanno un intonaco scelto per edificio (quello
 * di aTint se c'è, sfumato verso quello casuale prima della distanza a cui cambia il livello) e
 * una griglia di finestre (vetri che riflettono il cielo, persiane, vetrine al piano terra)
 * che in lontananza sfuma nel colore medio della facciata.
 */
const VERTEX_PARS = /* glsl */ `
attribute vec2 aLv;
attribute vec4 aInfo;
attribute vec4 aTint;
attribute vec2 aShift;
uniform float uWallTint;
varying vec2 vLv;
varying vec4 vInfo;
varying vec4 vTint;
varying vec3 vWp;
varying vec2 vAlong;
`;
const VERTEX_MAIN = /* glsl */ `
// la foto disegna i tetti spostati (src/wallTint.ts): si legge lì; lo spostamento sfuma prima del
// livello ridotto, che non lo ha
vLv = aLv + aShift * ( ${SHIFT_RANGE.toFixed(1)} * uWallTint * ( 1.0 - smoothstep( 420.0, 620.0, length( ( modelViewMatrix * vec4( transformed, 1.0 ) ).xyz ) ) ) );
vInfo = aInfo;
vTint = aTint;
vWp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
// direzione orizzontale lungo il muro, dalla normale della faccia: ricavarla nel fragment shader dalle
// derivate della posizione non funziona da vicino, dove la precisione dei float non basta più
vec3 wallNormal = mat3( modelMatrix ) * objectNormal;
vAlong = normalize( vec2( - wallNormal.z, wallNormal.x ) + vec2( 1e-4, 0.0 ) );
`;
const FRAGMENT_PARS = /* glsl */ `
varying vec2 vLv;
varying vec4 vInfo;
varying vec4 vTint;
varying vec3 vWp;
varying vec2 vAlong;
uniform float uWallTint;
${ORTHO_GLSL}
float bHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
// intonaci: bianco caldo, crema, ocra, rosa, grigio, giallo (valori sRGB, resi lineari al quadrato)
vec3 bPlaster( float id ) {
	float k = id * 6.0;
	vec3 c = vec3( 0.84, 0.80, 0.71 );
	if ( k > 1.0 ) c = vec3( 0.82, 0.73, 0.56 );
	if ( k > 2.0 ) c = vec3( 0.76, 0.60, 0.40 );
	if ( k > 3.0 ) c = vec3( 0.78, 0.57, 0.48 );
	if ( k > 4.0 ) c = vec3( 0.66, 0.66, 0.64 );
	if ( k > 5.0 ) c = vec3( 0.84, 0.76, 0.52 );
	return c * c;
}
// numero casuale di una cella, da soli interi: src/facade.ts lo ricalcola uguale (cellHash)
float bCell( vec2 ci, float k ) {
	uint h = ( uint( int( ci.x ) ) * 73856093u ) ^ ( uint( int( ci.y ) ) * 19349663u ) ^ ( uint( int( k ) ) * 83492791u );
	h ^= h >> 13;
	h *= 1540483477u;
	h ^= h >> 15;
	return float( h & 65535u ) / 65536.0;
}
float bRect( vec2 f, vec2 lo, vec2 hi, vec2 aa ) {
	vec2 e = smoothstep( lo - aa, lo + aa, f ) * ( 1.0 - smoothstep( hi - aa, hi + aa, f ) );
	return e.x * e.y;
}
`;
const FRAGMENT_MAIN = /* glsl */ `
float bRough = 0.82;
float bMetal = 0.0;
if ( vInfo.w > 0.5 ) {
	diffuseColor.rgb = orthoColor( vLv, 0.5 );
} else {
	// arrotondato: l'interpolazione lo sporca di qualche bit e i numeri casuali che ne derivano cambierebbero a ogni pixel
	float k = floor( vInfo.z * 4096.0 + 0.5 ); // numero dell'edificio
	float id = k / 4096.0;
	float y = vWp.y - vInfo.x; // altezza sopra la base dell'edificio
	float H = vInfo.y;
	vec3 wall = bPlaster( id ) * ( 0.9 + 0.2 * bHash( vec2( id, 3.7 ) ) );
	// colore letto dall'ortofoto, se l'edificio ne ha uno; sfuma prima che il tile passi al livello ridotto, che non lo ha
	float tinted = step( 0.004, vTint.r + vTint.g + vTint.b ) * uWallTint * ( 1.0 - smoothstep( 420.0, 620.0, length( vViewPosition ) ) );
	wall = mix( wall, pow( vTint.rgb, vec3( 2.2 ) ), tinted );
	wall *= 0.93 + 0.14 * texture2D( uNoise, vec2( vWp.x + vWp.z, vWp.y ) * 0.21 ).r;

	// coordinate sulla facciata: lungo il muro e in altezza
	vec2 cell = vec2( dot( vWp.xz, normalize( vAlong ) ) / ${FACADE.cellW.toFixed(2)} + id * 17.0, y / ${FACADE.cellH.toFixed(2)} );
	vec2 ci = floor( cell );
	vec2 f = cell - ci;
	vec2 aa = max( fwidth( cell ), vec2( 1e-5 ) );
	float detail = 1.0 - smoothstep( 0.04, 0.17, max( aa.x, aa.y ) );
	// solo piani interi sotto la gronda
	float storey = step( 0.0, ci.y ) * step( ( ci.y + 1.0 ) * ${FACADE.cellH.toFixed(2)}, H - ${FACADE.eave.toFixed(2)} );

	bool shop = ci.y < 0.5 && mod( k + 0.5, 7.0 ) > 4.0 && H > 9.0;
	// porta-finestra dove src/facade.ts mette un balcone (isBalcony); il mezzo in più tiene lontano il resto dai confini
	bool door = ci.y > 0.5 && H > 7.0 && mod( k + 0.5, 5.0 ) < 2.0 && mod( ci.x + k + 0.5, 3.0 ) < 1.0;
	vec2 lo = shop ? vec2( 0.06, 0.10 ) : vec2( ${FACADE.lo[0].toFixed(2)}, door ? ${FACADE.doorLo.toFixed(2)} : ${FACADE.lo[1].toFixed(2)} );
	vec2 hi = shop ? vec2( 0.94, 0.84 ) : vec2( ${FACADE.hi[0].toFixed(2)}, ${FACADE.hi[1].toFixed(2)} );
	float opening = bRect( f, lo, hi, aa ) * storey;
	float surround = bRect( f, lo - vec2( 0.035, 0.03 ), hi + vec2( 0.035, 0.05 ), aa ) * storey;

	float wh = bCell( ci, k );
	float shutter = shop || door ? 0.0 : step( wh, ${FACADE.closed.toFixed(2)} ); // persiane chiuse
	vec3 shutterColor = mix( vec3( 0.045, 0.10, 0.06 ), vec3( 0.13, 0.075, 0.045 ), step( 2.0, mod( k + 0.5, 4.0 ) ) );
	vec2 pane = ( f - lo ) / ( hi - lo );
	float slats = 0.5 + 0.5 * sin( ( pane.y - 0.5 ) * 13.0 * 2.0 * PI );
	shutterColor *= mix( 1.0, 0.72 + 0.56 * slats, 1.0 - smoothstep( 0.1, 0.35, aa.y * 26.0 ) );
	// Vetro più chiaro verso l'alto, spallette in ombra e tende a diverse altezze.
	// Il montante riprende i 6 cm del modello vicino, con bordo filtrato in pixel.
	float sky = smoothstep( 0.05, 0.95, pane.y );
	vec3 glass = mix( vec3( 0.09, 0.13, 0.16 ), vec3( 0.23, 0.31, 0.39 ), sky );
	float curtain = shop ? 0.0 : step( 0.68, wh ) * smoothstep( 0.0, 0.06 + aa.y, pane.y - ( 1.0 - wh ) * 2.4 );
	glass = mix( glass, vec3( 0.49, 0.44, 0.37 ), curtain );
	float reveal = min( min( pane.x, 1.0 - pane.x ), 1.0 - pane.y );
	glass *= mix( 0.48, 1.0, smoothstep( 0.0, 0.14, reveal ) );
	float bar = 1.0 - smoothstep( 0.011 - aa.x, 0.011 + aa.x, abs( f.x - 0.5 ) );
	bar *= 1.0 - smoothstep( 0.015, 0.045, aa.x );
	glass = mix( glass, vec3( 0.78, 0.77, 0.72 ), bar );
	float glazing = opening * ( 1.0 - shutter ) * ( 1.0 - bar ) * ( 1.0 - 0.65 * curtain );

	vec3 c = mix( wall, wall * 1.1 + 0.035, surround );
	c = mix( c, mix( glass, shutterColor, shutter ), opening );
	// da lontano la griglia diventa il colore medio della facciata
	c = mix( mix( wall, vec3( 0.16, 0.18, 0.20 ), 0.2 ), c, detail );
	// zoccolo e sottogronda un po' più scuri: l'ombra che la luce diffusa non raggiunge
	c *= mix( 0.66, 1.0, smoothstep( 0.0, 3.0, y ) ) * mix( 0.82, 1.0, smoothstep( 0.0, 0.9, H - y ) );
	diffuseColor.rgb = c;
	bRough = mix( 0.9, 0.07, glazing * detail );
	bMetal = 0.7 * glazing * detail;
}
`;

/** Normali a 8 bit per componente: 3 byte per vertice invece di 12, in memoria e sulla GPU. */
function packNormals(normals: ArrayLike<number>): BufferAttribute {
	const out = new Int8Array(normals.length);
	for (let i = 0; i < out.length; i++) out[i] = Math.round(normals[i] * 127);
	return new BufferAttribute(out, 3, true);
}

/** Dopo l'invio alla GPU la copia in memoria dei livelli semplificati non serve più. */
function freeAfterUpload(this: BufferAttribute) {
	(this as { array: unknown }).array = null;
}

export class BuildingLod {
	private ready = false;
	private tiles: TilesRenderer;
	private frame: GeoFrame;
	private queue: TileLod[] = [];
	private stats = { built: 0, ms: 0, prepared: 0, prepareMs: 0 };
	private smooth: MeshStandardMaterial;
	private flat: MeshStandardMaterial;
	private ground: MeshStandardMaterial;
	private tinting = false; // un tile alla volta: ognuno scarica qualche immagine
	/** 1: tetti letti nel punto corretto e muri con il colore dell'ortofoto, dove ci sono; 0: come senza src/wallTint.ts. */
	readonly wallTint = { value: 1 };

	constructor(tiles: TilesRenderer, frame: GeoFrame, lit: Lit, ortho: Ortho) {
		this.tiles = tiles;
		this.frame = frame;
		MeshoptSimplifier.ready.then(() => (this.ready = true));

		// Due soli materiali per tutti gli edifici. Il TilesRenderer chiama dispose() sui materiali
		// dei tile che scarica: qui non deve fare nulla, o lo shader verrebbe ricompilato ogni volta.
		const make = (flatShading: boolean) => {
			const m = lit(
				new MeshStandardMaterial({ roughness: 0.82, metalness: 0, side: DoubleSide, flatShading }),
				'building',
				(shader) => {
					Object.assign(shader.uniforms, ortho.uniforms, { uWallTint: this.wallTint });
					shader.vertexShader = shader.vertexShader
						.replace('#include <common>', `#include <common>${VERTEX_PARS}`)
						.replace('#include <begin_vertex>', `#include <begin_vertex>${VERTEX_MAIN}`);
					shader.fragmentShader = shader.fragmentShader
						.replace('#include <common>', `#include <common>${FRAGMENT_PARS}`)
						.replace('#include <color_fragment>', FRAGMENT_MAIN)
						.replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = bRough;')
						.replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = bMetal;');
				},
			);
			m.dispose = () => {};
			return m;
		};
		this.smooth = make(false);
		this.flat = make(true);

		// Lastre a terra (src/wallTint.ts): un colore per vertice e una grana, come un selciato.
		this.ground = lit(new MeshStandardMaterial({ roughness: 0.95, metalness: 0, side: DoubleSide }), 'building-ground', (shader) => {
			shader.uniforms.uNoise = ortho.uniforms.uNoise;
			shader.vertexShader = shader.vertexShader
				.replace('#include <common>', '#include <common>\nattribute vec3 aGround;\nvarying vec3 vGround;\nvarying vec3 vGroundWp;')
				.replace(
					'#include <begin_vertex>',
					'#include <begin_vertex>\nvGround = aGround;\nvGroundWp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
				)
				// Lungo il raggio verso la camera: sullo schermo resta dov'è ma vince sul terreno, che tra
				// un punto e l'altro della griglia può stare qualche decimetro sopra la lastra.
				.replace(
					'#include <project_vertex>',
					`#include <project_vertex>
mvPosition.xyz *= 1.0 - min( 0.5, ${GROUND_BIAS.toFixed(2)} / length( mvPosition.xyz ) );
gl_Position = projectionMatrix * mvPosition;`,
				);
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', '#include <common>\nvarying vec3 vGround;\nvarying vec3 vGroundWp;\nuniform sampler2D uNoise;')
				.replace(
					'#include <color_fragment>',
					'diffuseColor.rgb = pow( vGround, vec3( 2.2 ) ) * ( 0.85 + 0.3 * texture2D( uNoise, vGroundWp.xz * 0.21 ).r );',
				);
		});
		this.ground.dispose = () => {};
	}

	/**
	 * Da chiamare su `load-model`: unisce tetti e muri in un solo mesh (una draw call
	 * per tile invece di due) e prepara i dati per i livelli semplificati.
	 * `toScene` porta dal sistema del tile a quello della scena.
	 */
	prepare(scene: Object3D, toScene: Matrix4) {
		const t0 = performance.now();
		this.preparePart(scene, toScene);
		this.stats.prepared++;
		this.stats.prepareMs += performance.now() - t0;
	}

	private preparePart(scene: Object3D, toScene: Matrix4) {
		scene.updateMatrixWorld(true);
		const sceneInv = scene.matrixWorld.clone().invert();
		const parts: { mesh: Mesh; rel: Matrix4 }[] = [];
		scene.traverse((o) => {
			if (!(o instanceof Mesh) || !o.geometry.attributes.position) return;
			parts.push({ mesh: o, rel: new Matrix4().multiplyMatrices(sceneInv, o.matrixWorld) });
		});
		if (!parts.length) return;

		let vCount = 0;
		let iCount = 0;
		for (const { mesh } of parts) {
			const g = mesh.geometry;
			vCount += g.attributes.position.count;
			iCount += g.index ? g.index.count : g.attributes.position.count;
		}
		const pos = new Float32Array(vCount * 3);
		const nor = new Float32Array(vCount * 3);
		const batch = new Float32Array(vCount);
		const idx = new Uint32Array(iCount);
		const hasNormals = parts.every(({ mesh }) => mesh.geometry.attributes.normal);

		// "alto" nel sistema del tile: direzione che `toScene * matrixWorld` porta su +y
		const toWorld = new Matrix4().multiplyMatrices(toScene, scene.matrixWorld);
		const up = new Vector3(0, 1, 0).transformDirection(toWorld.clone().invert());

		const p = new Vector3();
		const n = new Vector3();
		const nm = new Matrix3();
		let vo = 0;
		let io = 0;
		for (const { mesh, rel } of parts) {
			const g = mesh.geometry;
			const gp = g.attributes.position;
			const gn = g.attributes.normal;
			const gb = g.attributes._batchid;
			nm.getNormalMatrix(rel);
			const identity = rel.equals(IDENTITY);
			const plain = (a: typeof gp) => !('isInterleavedBufferAttribute' in a) && !a.normalized && a.array instanceof Float32Array;
			if (identity && plain(gp)) pos.set(gp.array as Float32Array, vo * 3);
			else
				for (let v = 0; v < gp.count; v++) {
					p.fromBufferAttribute(gp, v).applyMatrix4(rel);
					const o = (vo + v) * 3;
					pos[o] = p.x;
					pos[o + 1] = p.y;
					pos[o + 2] = p.z;
				}
			if (gn) {
				if (identity && plain(gn)) nor.set(gn.array as Float32Array, vo * 3);
				else
					for (let v = 0; v < gn.count; v++) {
						n.fromBufferAttribute(gn, v).applyMatrix3(nm).normalize();
						const o = (vo + v) * 3;
						nor[o] = n.x;
						nor[o + 1] = n.y;
						nor[o + 2] = n.z;
					}
			}
			if (gb) for (let v = 0; v < gp.count; v++) batch[vo + v] = gb.getX(v);
			const count = g.index ? g.index.count : gp.count;
			if (g.index) {
				const src = g.index.array;
				for (let i = 0; i < count; i++) idx[io + i] = vo + src[i];
			} else for (let i = 0; i < count; i++) idx[io + i] = vo + i;
			vo += gp.count;
			io += count;
			mesh.removeFromParent();
			g.dispose();
			(Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((m) => m.dispose());
		}

		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(pos, 3));
		geom.setIndex(new BufferAttribute(idx, 1));
		if (hasNormals) geom.setAttribute('normal', new BufferAttribute(nor, 3));
		else {
			geom.computeVertexNormals();
			nor.set(geom.attributes.normal.array as Float32Array);
		}

		// Attributi per lo shader. Ogni edificio ha il suo numero (_BATCHID): se ne ricavano
		// la quota della base e l'altezza, più un numero casuale stabile per l'intonaco.
		const { area } = this.frame.meta;
		const lv = new Float32Array(vCount * 2);
		const info = new Float32Array(vCount * 4);
		const range = new Map<number, { min: number; max: number }>();
		const te = toWorld.elements;
		for (let v = 0; v < vCount; v++) {
			const x = pos[v * 3];
			const y = pos[v * 3 + 1];
			const z = pos[v * 3 + 2];
			const wx = te[0] * x + te[4] * y + te[8] * z + te[12];
			const wy = te[1] * x + te[5] * y + te[9] * z + te[13];
			const wz = te[2] * x + te[6] * y + te[10] * z + te[14];
			const { e, n: north } = this.frame.toLV95(wx, wz);
			lv[v * 2] = e - area.e0;
			lv[v * 2 + 1] = north - area.n0;
			info[v * 4] = wy;
			const r = range.get(batch[v]);
			if (!r) range.set(batch[v], { min: wy, max: wy });
			else {
				if (wy < r.min) r.min = wy;
				if (wy > r.max) r.max = wy;
			}
		}
		const seed = te[12] * 0.013 + te[14] * 0.029;
		for (let v = 0; v < vCount; v++) {
			const r = range.get(batch[v])!;
			const h = Math.sin(batch[v] * 12.9898 + seed) * 43758.5453;
			info[v * 4] = r.min;
			info[v * 4 + 1] = r.max - r.min;
			info[v * 4 + 2] = h - Math.floor(h);
			info[v * 4 + 3] = nor[v * 3] * up.x + nor[v * 3 + 1] * up.y + nor[v * 3 + 2] * up.z > ROOF_UP ? 1 : 0;
		}
		geom.setAttribute('aLv', new BufferAttribute(lv, 2));
		geom.setAttribute('aInfo', new BufferAttribute(info, 4));
		geom.setAttribute('normal', packNormals(nor));
		geom.computeBoundingSphere();
		const full = new Mesh(geom, this.smooth);
		full.name = 'buildings_lod0';
		full.castShadow = full.receiveShadow = true;
		scene.add(full);
		full.updateMatrixWorld();

		scene.userData.lod = {
			scene,
			meshes: [full, null, null],
			level: 0,
			hidden0: 0,
			onGpu0: true,
			tint: 'todo',
			slab: null,
			positions: pos,
			indices: idx,
			lv,
			info,
			up,
		} satisfies TileLod;
	}

	private build(t: TileLod, level: number) {
		const pos = t.positions!;
		const lv = t.lv!;
		const info = t.info!;
		// salda i vertici con la stessa posizione (le normali piatte li duplicano)
		const remap = MeshoptSimplifier.generatePositionRemap(pos, 3);
		const welded = new Uint32Array(t.indices!.length);
		for (let i = 0; i < welded.length; i++) welded[i] = remap[t.indices![i]];
		const [out] = MeshoptSimplifier.simplify(welded, pos, 3, 0, LEVELS[level].error, [
			'ErrorAbsolute',
			'Prune',
			// i modelli hanno molti bordi aperti: senza Permissive quasi nulla si semplifica
			'Permissive',
		]);

		// geometria non indicizzata a facce piatte; tetto o muro dall'orientamento della faccia
		const n = out.length;
		const gp = new Float32Array(n * 3);
		const gl = new Float32Array(n * 2);
		const gi = new Float32Array(n * 4);
		const a = new Vector3();
		const b = new Vector3();
		const c = new Vector3();
		for (let f = 0; f < n; f += 3) {
			a.fromArray(pos, out[f] * 3);
			b.fromArray(pos, out[f + 1] * 3);
			c.fromArray(pos, out[f + 2] * 3);
			gp.set([a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z], f * 3);
			const roof = b.sub(a).cross(c.sub(a)).normalize().dot(t.up) > ROOF_UP ? 1 : 0;
			for (let k = 0; k < 3; k++) {
				const src = out[f + k];
				gl[(f + k) * 2] = lv[src * 2];
				gl[(f + k) * 2 + 1] = lv[src * 2 + 1];
				gi.set(info.subarray(src * 4, src * 4 + 3), (f + k) * 4);
				gi[(f + k) * 4 + 3] = roof;
			}
		}
		const geom = new BufferGeometry();
		geom.setAttribute('position', new BufferAttribute(gp, 3));
		geom.setAttribute('aLv', new BufferAttribute(gl, 2));
		geom.setAttribute('aInfo', new BufferAttribute(gi, 4));
		geom.computeVertexNormals();
		geom.setAttribute('normal', packNormals(geom.attributes.normal.array));
		geom.computeBoundingSphere();
		for (const attribute of Object.values(geom.attributes)) (attribute as BufferAttribute).onUpload(freeAfterUpload);
		const mesh = new Mesh(geom, this.flat);
		mesh.name = `buildings_lod${level}`;
		mesh.userData.noCollide = true;
		mesh.castShadow = mesh.receiveShadow = true;
		mesh.visible = false;
		t.scene.add(mesh);
		mesh.updateMatrixWorld();
		t.meshes[level] = mesh;

		if (t.meshes.every(Boolean)) {
			t.positions = null;
			t.indices = null;
			t.lv = null;
			t.info = null;
		}
	}

	/** Stima lo spostamento dell'ortofoto sugli edifici di un tile e aggiunge al livello completo la correzione dei tetti e il colore dei muri. */
	private async tint(t: TileLod) {
		this.tinting = true;
		t.tint = 'busy';
		try {
			const mesh = t.meshes[0]!;
			mesh.updateWorldMatrix(true, false); // un tile appena arrivato non è ancora stato disegnato
			const { colors, shift, ground } = await wallTints(mesh.geometry, mesh.matrixWorld, this.frame);
			// se nel frattempo il tile è stato scaricato gli attributi vanno persi con lui
			if (colors) mesh.geometry.setAttribute('aTint', new BufferAttribute(colors, 4, true));
			if (shift) mesh.geometry.setAttribute('aShift', new BufferAttribute(shift, 2, true));
			if (ground) {
				const geom = new BufferGeometry();
				geom.setAttribute('position', new BufferAttribute(ground.position, 3));
				geom.setAttribute('aGround', new BufferAttribute(ground.color, 3, true));
				geom.computeVertexNormals();
				geom.computeBoundingSphere();
				for (const attribute of Object.values(geom.attributes)) (attribute as BufferAttribute).onUpload(freeAfterUpload);
				const slab = new Mesh(geom, this.ground);
				slab.name = 'buildings_ground';
				slab.userData.noCollide = true;
				slab.receiveShadow = true;
				slab.visible = false;
				t.scene.add(slab);
				slab.updateMatrixWorld();
				t.slab = slab;
			}
		} catch (err) {
			console.warn('Colore dei muri non calcolato', err);
		} finally {
			t.tint = 'done';
			this.tinting = false;
		}
	}

	/** Sceglie il livello di ogni tile in base alla distanza dalla camera. */
	update(cameraPos: Vector3, dt = 1 / 60) {
		let changed = false;
		const queue = this.queue;
		queue.length = 0;
		let toTint: TileLod | undefined;
		let toTintD = TINT_WITHIN;
		for (const scene of this.tiles.group.children) {
			const t = scene.userData.lod as TileLod | undefined;
			const sphere = scene.userData.sphere as Sphere | undefined;
			if (!t || !sphere) continue;
			const d = Math.max(0, sphere.center.distanceTo(cameraPos) - sphere.radius);

			// livello desiderato con isteresi rispetto all'attuale
			let want = 0;
			for (let l = LEVELS.length - 1; l > 0; l--) {
				const edge = LEVELS[l].from + (l > t.level ? HYSTERESIS : -HYSTERESIS);
				if (d > edge) {
					want = l;
					break;
				}
			}
			const hide = d > HIDE_BEYOND;
			if (t.tint === 'todo' && d < toTintD) {
				toTint = t;
				toTintD = d;
			}
			if (!t.meshes[want]) {
				queue.push(t);
				(t as TileLod & { want?: number }).want = want;
			}
			// se il livello voluto non è pronto, usa il più vicino già costruito
			let show = want;
			while (show > 0 && !t.meshes[show]) show--;
			if (show !== t.level) changed = true;
			t.level = show;
			t.meshes.forEach((m, l) => m && (m.visible = !hide && l === show));
			if (t.slab) t.slab.visible = !hide && show === 0 && this.wallTint.value > 0;

			// il livello completo non mostrato lascia la GPU; i dati restano qui per collisioni e ritorno
			if (show === 0 && !hide) {
				t.hidden0 = 0;
				t.onGpu0 = true;
			} else if (t.onGpu0 && (t.hidden0 += dt) > RELEASE_SECONDS) {
				t.meshes[0]!.geometry.dispose();
				t.onGpu0 = false;
			}
		}

		if (toTint && !this.tinting) void this.tint(toTint);

		if (!this.ready || !queue.length) return changed;
		// prima i tile più vicini
		queue.sort((x, y) => (x.scene.userData.sphere as Sphere).center.distanceToSquared(cameraPos) -
			(y.scene.userData.sphere as Sphere).center.distanceToSquared(cameraPos));
		const start = performance.now();
		for (const t of queue) {
			if (performance.now() - start > BUDGET_MS) break;
			const want = (t as TileLod & { want: number }).want;
			if (!t.positions) continue;
			this.build(t, want);
			this.stats.built++;
		}
		this.stats.ms += performance.now() - start;
		return changed;
	}
}
