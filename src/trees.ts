import {
	BufferAttribute,
	BufferGeometry,
	Color,
	CylinderGeometry,
	DataTexture,
	DoubleSide,
	BackSide,
	FrontSide,
	Group,
	IcosahedronGeometry,
	InstancedBufferAttribute,
	InstancedMesh,
	LinearFilter,
	LinearMipmapLinearFilter,
	MathUtils,
	Matrix4,
	type Mesh,
	MeshDepthMaterial,
	MeshStandardMaterial,
	type PerspectiveCamera,
	Quaternion,
	RGBAFormat,
	Sphere,
	SRGBColorSpace,
	Vector3,
	Vector4,
	type WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Lit } from './atmosphere';
import { reference } from './graphics';
import type { GeoFrame } from './geo';
import treeUrl from './models/albero.glb?url';
import { ORTHO_GLSL, type Ortho } from './ortho';
import { fetchData, isPermanent, newAttempts, PermanentError, recordFailure, retryDue, untilRetry, type Attempts } from './retry';

/**
 * Alberi: posizione e altezza di ogni albero dell'area vengono dal tileset swisstopo della vegetazione,
 * letto una volta da scripts/backdrop.mjs e scritto in un file per km² (tre byte per albero). Il modello
 * swisstopo è schematico: qui si disegnano chiome proprie, colorate con l'ortofoto nel punto in cui sta
 * l'albero. Dall'alto il bosco resta quello della foto, di lato acquista volume e ombre.
 *
 * Da vicino l'albero è quello modellato in Blender (scripts/blender/modelli.py): tronco con i rami,
 * sei masse di fogliame e i ciuffi che ne escono. Più lontano, e finché il modello non è arrivato,
 * valgono gli alberi costruiti qui da makeTree.
 *
 * Niente compare di colpo:
 *  - i dati di un km² arrivano prima che i suoi alberi siano a portata, e sono pochi kB;
 *  - verso la fine della portata ogni albero cala nel terreno, e ognuno ha una portata un po' diversa:
 *    il bosco lontano si dirada, invece di finire su una linea;
 *  - il livello di dettaglio lo sceglie lo shader albero per albero, dalla sua distanza. Tra un livello
 *    e l'altro prima compare a poco a poco il nuovo (copertura dei campioni MSAA) mentre il vecchio è
 *    ancora intero, poi il vecchio se ne va: in ogni momento uno dei due copre tutto, e dietro non si
 *    vede il terreno. Gli alberi stanno in zolle di 250 m: una zolla si disegna con tutti i livelli che
 *    la toccano, e in ognuno gli alberi fuori dalla sua fascia si riducono a un punto.
 *
 * Quello che costa sono i vertici (su un telefono gli alberi erano metà del frame), quindi:
 *  - le geometrie generate qui sono indicizzate: 12 vertici per l'albero lontano invece di 60;
 *  - il livello più vicino, che ha più di duemila vertici, si disegna a riquadri di 62 m e non a zolle:
 *    passano dallo shader solo gli alberi dei riquadri davvero vicini;
 *  - l'ultimo livello è opaco, senza ritaglio: la scheda grafica scarta i pixel nascosti prima di calcolarli;
 *  - su smartphone e tablet fanno ombra solo gli alberi vicini.
 */
const FORMAT = 1;
const RANGE = 2200; // m: oltre, il bosco è solo ortofoto
const PATCH = 4; // riquadri del file per lato in una zolla: 250 m
const LOAD_MARGIN = 350; // m oltre la portata: da qui si scaricano i dati di un km²
const BUILD_MARGIN = 80; // m oltre la portata: da qui si prepara una zolla
const DROP_MARGIN = 600; // m oltre la portata: da qui una zolla si libera
const CLOSE_KEEP = 60; // m oltre la sua fascia: da qui un riquadro del livello più vicino si libera
const BUILD_MS = 2; // tempo per preparare zolle in un frame, a scena visibile
const DOWNLOADS = 8;
/** Masse di fogliame della chioma: centro, raggio orizzontale e verticale (albero alto 1, largo 1). */
const LUMPS_FULL = [
	[0.02, 0.58, 0, 0.36, 0.3],
	[0.2, 0.5, 0.1, 0.27, 0.2],
	[-0.18, 0.52, 0.15, 0.27, 0.2],
	[-0.05, 0.5, -0.22, 0.28, 0.2],
	[-0.03, 0.8, 0, 0.27, 0.2],
];
const LUMPS_ONE = [[0, 0.63, 0, 0.5, 0.37]];

/**
 * Livelli di dettaglio della chioma: fine della fascia di distanza, distanza su cui il livello successivo
 * compare (e, subito dopo, altrettanta su cui questo se ne va), suddivisioni dell'icosaedro.
 */
const LEVELS = [
	{ to: 130, blend: 12, detail: 1, lumps: LUMPS_FULL, cards: 80, trunk: true, shadow: true },
	{ to: 700, blend: 45, detail: 1, lumps: LUMPS_ONE, cards: 18, trunk: true, shadow: true },
	{ to: 1e9, blend: 1, detail: 0, lumps: LUMPS_ONE, cards: 0, trunk: false, shadow: false },
];
/** Punto opaco della texture delle foglie, usato da masse e tronco. */
const SOLID_UV = 0.5;
/** Colore di quel punto (sRGB): il livello senza texture parte da qui. */
const LEAF_BASE = [112, 122, 100];
/** Rapporto medio altezza / larghezza di un albero: le istanze sono scalate così, i ciuffi vanno compensati. */
const ASPECT = 1.7;

const seeded = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

/**
 * Ciuffo di foglie con il bordo frastagliato, su fondo trasparente. Il colore è solo una
 * variazione di luminosità: la tinta viene dall'ortofoto. Il centro è pieno, e lo usano
 * anche le masse interne della chioma, che così restano opache a ogni distanza.
 */
function makeLeafTexture(anisotropy: number) {
	const size = 512;
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = size;
	const ctx = canvas.getContext('2d')!;
	const rnd = seeded(4711);
	const base = LEAF_BASE;
	ctx.fillStyle = `rgb(${base})`;
	ctx.beginPath();
	ctx.arc(size / 2, size / 2, size * 0.2, 0, Math.PI * 2);
	ctx.fill();
	for (let i = 0; i < 1500; i++) {
		const angle = rnd() * Math.PI * 2;
		const k = rnd() ** 0.55; // 0 al centro, 1 al bordo: più foglie verso l'esterno
		const radius = k * 0.44 * size;
		const length = size * (0.028 + 0.03 * rnd());
		const width = length * (0.36 + 0.2 * rnd());
		ctx.save();
		ctx.translate(size / 2 + Math.cos(angle) * radius, size / 2 + Math.sin(angle) * radius);
		ctx.rotate(angle + (rnd() - 0.5) * 2.4);
		// dentro il ciuffo le foglie sono in ombra, fuori prendono luce
		const light = 30 + 20 * k + 12 * rnd();
		ctx.fillStyle = `hsl(${70 + 40 * rnd()}, ${14 + 14 * rnd()}%, ${light}%)`;
		ctx.beginPath();
		ctx.moveTo(-length / 2, 0);
		ctx.quadraticCurveTo(0, -width, length / 2, 0);
		ctx.quadraticCurveTo(0, width, -length / 2, 0);
		ctx.fill();
		ctx.strokeStyle = `hsla(80, 15%, ${light - 12}%, 0.7)`;
		ctx.lineWidth = 1;
		ctx.beginPath();
		ctx.moveTo(-length / 2, 0);
		ctx.lineTo(length / 2, 0);
		ctx.stroke();
		ctx.restore();
	}
	// i pixel trasparenti prendono il colore medio: senza, il filtraggio scurirebbe il bordo delle foglie
	const image = ctx.getImageData(0, 0, size, size);
	const data = new Uint8Array(image.data.buffer);
	for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 0) data.set(base, i);
	const tex = new DataTexture(data, size, size, RGBAFormat);
	tex.colorSpace = SRGBColorSpace;
	tex.generateMipmaps = true;
	tex.minFilter = LinearMipmapLinearFilter;
	tex.magFilter = LinearFilter;
	tex.anisotropy = Math.min(anisotropy, 4);
	tex.needsUpdate = true;
	return tex;
}
/**
 * GLSL: quanto un albero appartiene al livello che lo sta disegnando, dalla sua distanza dalla camera.
 * `uEye` è la camera della scena anche nei passaggi delle ombre e del riflesso; `uBand` = inizio e fine
 * della fascia e larghezza delle due sfumature. Il livello compare tra l'inizio e l'inizio più la sua
 * sfumatura; se ne va solo dopo che il successivo è comparso del tutto.
 */
const BAND_GLSL = /* glsl */ `
uniform vec3 uEye;
uniform vec4 uBand;
float treeWeight( float d ) {
	return smoothstep( uBand.x, uBand.x + uBand.z, d ) * ( 1.0 - smoothstep( uBand.y + uBand.w, uBand.y + 2.0 * uBand.w, d ) );
}
`;

/** Un riquadro del file dentro una zolla: le sue istanze sono contigue, e il livello più vicino si disegna da qui. */
interface Close {
	start: number;
	count: number;
	sphere: Sphere;
	mesh: InstancedMesh | null;
}

interface Patch {
	sphere: Sphere;
	blocks: number[]; // riquadri del file che la compongono
	count: number;
	meshes: InstancedMesh[] | null; // uno per livello dal secondo in poi, con le stesse istanze
	close: Close[];
	live: number; // riquadri con il mesh del livello più vicino
}

interface Cell {
	e: number; // angolo sud-ovest in LV95
	n: number;
	sphere: Sphere;
	state: 'none' | 'loading' | 'ready' | 'failed';
	attempts: Attempts; // dopo un download fallito: quando riprovare
	data: Uint8Array | null;
	offsets: Uint32Array | null; // dove cominciano gli alberi di ogni riquadro
	patches: Patch[];
}

interface TreeIndex {
	format: number;
	blocks: number;
	heightStep: number;
	cells: Record<string, number>;
}

/** Normale di un punto della chioma: verso l'esterno dell'intera chioma, piegata in alto. */
function crownNormal(x: number, y: number, z: number, out: Vector3) {
	out.set(x, (y - 0.6) * 1.3, z).normalize();
	out.y += 0.3;
	return out.normalize();
}

/**
 * Albero unitario: alto 1, chioma larga 1, base nell'origine. La chioma è fatta di masse
 * piene, che danno il volume, più ciuffi di foglie (quadrati con la texture ritagliata)
 * che ne escono e rompono il profilo.
 */
function makeTree(detail: number, lumps: number[][], cards: number, trunk: boolean) {
	const ico = new IcosahedronGeometry(1, detail);
	const src = ico.attributes.position;
	const positions: number[] = [];
	const normals: number[] = [];
	const uvs: number[] = [];
	let barkFrom = Infinity; // primo vertice del tronco
	const d = new Vector3();
	const n = new Vector3();
	// con i ciuffi attorno, le masse si ritirano un po' verso l'interno
	const shrink = cards > 0 ? 0.84 : 1;
	lumps.forEach(([cx, cy, cz, r, ry], li) => {
		for (let i = 0; i < src.count; i++) {
			d.fromBufferAttribute(src, i).normalize();
			// superficie a bozzi: il raggio varia con la direzione, uguale per i vertici duplicati
			const bump =
				Math.sin(d.x * 3.1 + 1.3 + li) * Math.sin(d.y * 4.7 + 0.7) * Math.sin(d.z * 3.9 + 2.1 - li) +
				0.5 * Math.sin(d.x * 7.3 + d.z * 5.1 + li * 2) * Math.sin(d.y * 6.1 + 0.4);
			const k = (1 + 0.22 * bump) * shrink;
			const x = cx + d.x * r * k;
			const y = cy + d.y * ry * k;
			const z = cz + d.z * r * k;
			positions.push(x, y, z);
			// normale a metà tra quella della massa e quella dell'intera chioma:
			// la chioma prende luce come un volume, non come una sfera lucida
			crownNormal(x, y, z, n).multiplyScalar(0.7).addScaledVector(d, 0.3).normalize();
			normals.push(n.x, n.y, n.z);
			uvs.push(SOLID_UV, SOLID_UV);
		}
	});
	ico.dispose();

	const rnd = seeded(97 + cards * 13 + detail);
	const t = new Vector3();
	const b = new Vector3();
	const corner = new Vector3();
	const quad = [
		[-1, -1, 0, 0],
		[1, -1, 1, 0],
		[1, 1, 1, 1],
		[-1, -1, 0, 0],
		[1, 1, 1, 1],
		[-1, 1, 0, 1],
	];
	for (let c = 0; c < cards; c++) {
		const [cx, cy, cz, r, ry] = lumps[c % lumps.length];
		// punto sulla superficie della massa, più spesso in alto e verso l'esterno dell'albero
		d.set(rnd() * 2 - 1 + cx * 2.5, rnd() * 2 - 0.7, rnd() * 2 - 1 + cz * 2.5).normalize();
		const px = cx + d.x * r * 0.9;
		const py = cy + d.y * ry * 0.9;
		const pz = cz + d.z * r * 0.9;
		// il ciuffo guarda più o meno verso l'esterno, ruotato a caso nel suo piano
		n.set(d.x + rnd() - 0.5, d.y + rnd() - 0.5, d.z + rnd() - 0.5).normalize();
		t.set(rnd() - 0.5, rnd() - 0.5, rnd() - 0.5).cross(n).normalize();
		b.crossVectors(n, t);
		const half = 0.11 + 0.07 * rnd();
		t.multiplyScalar(half);
		b.multiplyScalar(half);
		t.y /= ASPECT;
		b.y /= ASPECT;
		for (const [u, v, tu, tv] of quad) {
			corner.set(px, py, pz).addScaledVector(t, u).addScaledVector(b, v);
			positions.push(corner.x, corner.y, corner.z);
			crownNormal(corner.x, corner.y, corner.z, n);
			normals.push(n.x, n.y, n.z);
			uvs.push(tu, tv);
		}
	}

	if (trunk) {
		const cyl = new CylinderGeometry(0.022, 0.04, 0.45, 6, 1, true).translate(0, 0.225, 0).toNonIndexed();
		barkFrom = positions.length / 3;
		positions.push(...(cyl.attributes.position.array as Float32Array));
		normals.push(...(cyl.attributes.normal.array as Float32Array));
		for (let i = 0; i < cyl.attributes.position.count; i++) uvs.push(SOLID_UV, SOLID_UV);
		cyl.dispose();
	}
	// Ogni triangolo ha portato i suoi tre vertici, ma quelli nello stesso punto sono uguali in tutto
	// (anche nella normale, che dipende solo dalla posizione): se ne tiene uno e si indicizza.
	const ids = new Map<string, number>();
	const index: number[] = [];
	const p: number[] = [];
	const nn: number[] = [];
	const t2: number[] = [];
	const bark: number[] = [];
	const q = (v: number) => Math.round(v * 1e5);
	for (let v = 0; v < positions.length / 3; v++) {
		const isBark = v >= barkFrom ? 1 : 0;
		const key = `${q(positions[v * 3])},${q(positions[v * 3 + 1])},${q(positions[v * 3 + 2])},${q(normals[v * 3])},${q(normals[v * 3 + 1])},${q(normals[v * 3 + 2])},${q(uvs[v * 2])},${q(uvs[v * 2 + 1])},${isBark}`;
		let id = ids.get(key);
		if (id === undefined) {
			ids.set(key, (id = bark.length));
			p.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
			nn.push(normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]);
			t2.push(uvs[v * 2], uvs[v * 2 + 1]);
			bark.push(isBark);
		}
		index.push(id);
	}
	const g = new BufferGeometry();
	g.setIndex(index);
	g.setAttribute('position', new BufferAttribute(new Float32Array(p), 3));
	g.setAttribute('normal', new BufferAttribute(new Float32Array(nn), 3));
	g.setAttribute('uv', new BufferAttribute(new Float32Array(t2), 2));
	g.setAttribute('aBark', new BufferAttribute(new Uint8Array(bark), 1));
	return g;
}

/**
 * Albero modellato in Blender, portato alle convenzioni di makeTree: alto 1, chioma larga 1, base
 * nell'origine, `aBark` a 1 su tronco e rami. Le normali si rifanno qui: quelle del file sono piatte,
 * faccia per faccia, mentre la chioma deve prendere luce come un volume solo.
 */
async function loadTree(): Promise<BufferGeometry> {
	const gltf = await new GLTFLoader().loadAsync(treeUrl);
	const source = (gltf.scene.getObjectByName('albero') as Mesh | undefined)?.geometry;
	if (!source?.index || !source.attributes._bark) throw new Error('albero.glb senza il modello atteso');
	const pos = source.attributes.position;
	const uv = source.attributes.uv;
	const barkIn = source.attributes._bark;
	const count = pos.count;
	let top = 0;
	let x0 = Infinity;
	let x1 = -Infinity;
	let z0 = Infinity;
	let z1 = -Infinity;
	for (let i = 0; i < count; i++) {
		top = Math.max(top, pos.getY(i));
		x0 = Math.min(x0, pos.getX(i));
		x1 = Math.max(x1, pos.getX(i));
		z0 = Math.min(z0, pos.getZ(i));
		z1 = Math.max(z1, pos.getZ(i));
	}
	const sx = 1 / Math.max(x1 - x0, z1 - z0);
	const sy = 1 / top;
	const positions = new Float32Array(count * 3);
	for (let i = 0; i < count; i++) positions.set([pos.getX(i) * sx, pos.getY(i) * sy, pos.getZ(i) * sx], i * 3);

	// normali lisce: ogni vertice prende la somma delle normali delle facce che toccano quel punto
	const index = source.index.array;
	const smooth = new Map<string, Vector3>();
	const key = (i: number) => `${Math.round(positions[i * 3] * 2e3)},${Math.round(positions[i * 3 + 1] * 2e3)},${Math.round(positions[i * 3 + 2] * 2e3)}`;
	const a = new Vector3();
	const b = new Vector3();
	const c = new Vector3();
	for (let f = 0; f < index.length; f += 3) {
		a.fromArray(positions, index[f] * 3);
		b.fromArray(positions, index[f + 1] * 3).sub(a);
		c.fromArray(positions, index[f + 2] * 3).sub(a);
		b.cross(c);
		for (let v = 0; v < 3; v++) {
			const k = key(index[f + v]);
			const sum = smooth.get(k);
			if (sum) sum.add(b);
			else smooth.set(k, b.clone());
		}
	}
	const normals = new Float32Array(count * 3);
	const bark = new Uint8Array(count);
	const n = new Vector3();
	for (let i = 0; i < count; i++) {
		const own = smooth.get(key(i))!;
		bark[i] = barkIn.getX(i) > 0.5 ? 1 : 0;
		const card = Math.abs(uv.getX(i) - SOLID_UV) > 0.01 || Math.abs(uv.getY(i) - SOLID_UV) > 0.01;
		if (bark[i]) n.copy(own).normalize();
		else {
			crownNormal(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2], n);
			// le masse tengono un po' della loro forma, i ciuffi prendono luce come la chioma intera
			if (!card) n.multiplyScalar(0.7).addScaledVector(a.copy(own).normalize(), 0.3).normalize();
		}
		n.toArray(normals, i * 3);
	}
	const g = new BufferGeometry();
	g.setIndex(source.index);
	g.setAttribute('position', new BufferAttribute(positions, 3));
	g.setAttribute('normal', new BufferAttribute(normals, 3));
	g.setAttribute('uv', uv);
	g.setAttribute('aBark', new BufferAttribute(bark, 1));
	return g;
}

export function createTrees(
	frame: GeoFrame,
	camera: PerspectiveCamera,
	renderer: WebGLRenderer,
	lit: Lit,
	ortho: Ortho,
	/**
	 * `range`: fin dove si vedono gli alberi; `farShadows`: fanno ombra anche quelli oltre il livello più vicino;
	 * `closeTo` e `mediumTo`: fin dove arrivano il primo e il secondo livello di dettaglio.
	 */
	{ range = RANGE, farShadows = true, closeTo = LEVELS[0].to, mediumTo = LEVELS[1].to } = {},
) {
	// i livelli con le distanze di questo dispositivo; la sfumatura si accorcia in proporzione
	const levels = LEVELS.map((level, li) => {
		const to = li === 0 ? closeTo : li === 1 ? mediumTo : level.to;
		return { ...level, to, blend: (level.blend * to) / level.to };
	});
	const shadowShape = farShadows && !reference ? makeTree(0, LUMPS_ONE, 0, true) : null;
	const geometries = levels.map((l) => makeTree(l.detail, l.lumps, l.cards, l.trunk));
	const { area } = frame.meta;
	const leaves = makeLeafTexture(renderer.capabilities.getMaxAnisotropy());
	const uEye = { value: new Vector3() };
	const coverage = { value: true };
	const uReach = { value: range };
	const last = levels.length - 1;

	// Un materiale per livello: lo stesso programma, cambia solo la fascia di distanza. Lo stesso vale per
	// il materiale delle ombre, dove a ogni distanza fa ombra un livello solo.
	const materials = levels.map((level, li) => {
		const from = li ? levels[li - 1] : { to: -1e9, blend: 1 };
		const uBand = { value: new Vector4(from.to, level.to, from.blend, level.blend) };
		// L'ultimo livello è una massa sola, senza ciuffi da ritagliare: resta opaco e senza texture. Compare
		// dentro il livello precedente, che ha la stessa forma, e si vede quando quello se ne va.
		const treeMaterial =
			li === last
				? new MeshStandardMaterial({ roughness: 0.92, metalness: 0, color: new Color().setRGB(LEAF_BASE[0] / 255, LEAF_BASE[1] / 255, LEAF_BASE[2] / 255, SRGBColorSpace), side: FrontSide })
				: new MeshStandardMaterial({
						roughness: 0.92,
						metalness: 0,
						map: leaves,
						// i ciuffi sono ritagliati dalla trasparenza della texture; con l'MSAA il bordo resta morbido
						alphaTest: 0.35,
						alphaToCoverage: true,
						side: DoubleSide,
						shadowSide: BackSide,
					});
		const color = lit(treeMaterial, 'tree', (shader) => {
			Object.assign(shader.uniforms, ortho.uniforms, { uEye, uBand, uReach, uCoverage: coverage });
			shader.vertexShader = shader.vertexShader
				.replace('#include <common>', `#include <common>\nattribute float aBark;\nuniform float uReach;\nvarying vec3 vObj;\nvarying float vBark;\nvarying float vFade;\n${BAND_GLSL}`)
				.replace(
					'#include <begin_vertex>',
					/* glsl */ `#include <begin_vertex>
					vObj = position;
					vBark = aBark;
					vFade = 1.0;
					#if defined( USE_INSTANCING ) && defined( USE_INSTANCING_COLOR )
						float treeD = distance( ( modelMatrix * instanceMatrix[ 3 ] ).xyz, uEye );
						vFade = treeWeight( treeD );
						// verso la fine della sua portata l'albero cala nel terreno; fuori dalla fascia del livello si riduce a un punto
						float treeReach = uReach * ( 0.8 + 0.2 * instanceColor.z );
						transformed *= ( 1.0 - smoothstep( 0.82 * treeReach, treeReach, treeD ) ) * step( 0.004, vFade );
					#endif`,
				);
			shader.fragmentShader = shader.fragmentShader
				.replace('#include <common>', '#include <common>\nuniform bool uCoverage;')
				.replace('#include <common>', `#include <common>\nvarying vec3 vObj;\nvarying float vBark;\nvarying float vFade;\n${ORTHO_GLSL}`)
				.replace(
					'#include <color_fragment>',
					/* glsl */ `
					// Rumore su tre piani pesati con la direzione dal centro della chioma: con una sola
					// proiezione il disegno si allungherebbe a strisce sulle superfici parallele a quella direzione.
					vec3 coarse = vec3( 0.5 );
					vec3 fine = vec3( 0.5 );
					// luminosità della texture delle foglie rispetto al suo valore medio
					float leafTone = clamp( dot( diffuseColor.rgb, vec3( 0.3, 0.6, 0.1 ) ) / 0.19, 0.55, 1.25 );
					#ifdef USE_COLOR
						vec3 tq = vObj * vec3( 2.3, 4.2, 2.3 ) + vColor.z * 7.0; // l'albero è più alto che largo: il rumore va compensato
						vec3 tw = normalize( vObj - vec3( 0.0, 0.62, 0.0 ) );
						tw *= tw;
						// Sul tronco uno dei tre campioni segue le striature della corteccia.
						vec2 barkUV = vObj.xz * 17.0 + vObj.y * vec2( 0.35, 0.18 );
						coarse = vec3( texture2D( uNoise, tq.yz ).r, texture2D( uNoise, mix( tq.zx, barkUV, vBark ) ).r, texture2D( uNoise, tq.xy ).r );
						fine = vec3( texture2D( uNoise, tq.yz * 5.7 ).r, texture2D( uNoise, tq.zx * 5.7 ).r, texture2D( uNoise, tq.xy * 5.7 ).r );
						// vColor = (posizione nell'ortofoto d'insieme, numero casuale dell'albero)
						vec3 photo = texture2D( uOverview, vColor.xy, 1.2 ).rgb;
						float lum = dot( photo, vec3( 0.3, 0.6, 0.1 ) );
						// il colore è quello della foto, tirato verso il verde dove la foto non mostra fogliame
						// (strada, tetto, prato chiaro): lì la foto è grigia o troppo luminosa per una chioma
						float sat = ( max( photo.r, max( photo.g, photo.b ) ) - min( photo.r, min( photo.g, photo.b ) ) ) / max( max( photo.r, max( photo.g, photo.b ) ), 1e-3 );
						float foliage = smoothstep( 0.15, 0.45, sat ) * ( 1.0 - smoothstep( 0.1, 0.22, lum ) ) * step( photo.r, photo.g );
						vec3 leaf = mix( vec3( 0.15, 0.24, 0.07 ) * ( 0.4 + 2.2 * min( lum, 0.16 ) ), photo, 0.1 + 0.55 * foliage );
						leaf *= min( 1.0, 0.11 / max( dot( leaf, vec3( 0.3, 0.6, 0.1 ) ), 1e-3 ) ); // mai più chiara di una chioma al sole
						leaf = mix( leaf, leaf * vec3( 1.25, 1.1, 0.7 ), smoothstep( 0.6, 1.0, vColor.z ) ); // qualche chioma più gialla
						float clump = dot( coarse + fine, tw ) * 0.5;
						// più scuro in basso e nelle pieghe tra le masse di fogliame, dove la luce non entra
						float depth = smoothstep( 0.12, 0.46, length( ( vObj - vec3( 0.0, 0.62, 0.0 ) ) * vec3( 1.0, 1.15, 1.0 ) ) );
						leaf *= mix( 1.0, leafTone, 0.6 ) * ( 0.45 + 1.0 * clump ) * mix( 0.5, 1.0, smoothstep( 0.25, 0.9, vObj.y ) ) * mix( 0.6, 1.0, depth ) * ( 0.8 + 0.3 * vColor.z );
						float trunk = step( 0.5, vBark );
						vec3 bark = vec3( 0.09, 0.059, 0.037 ) * ( 0.52 + coarse.y );
						bark *= mix( 0.4, 1.0, smoothstep( 0.0, 0.13, vObj.y ) );
						diffuseColor.rgb = mix( leaf, bark, trunk );
					#endif`,
				)
				// le foglie lasciano passare luce: il lato in ombra della chioma non è mai nero
				.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * ( 0.18 * ( 1.0 - vBark ) );')
				// tra un livello e l'altro l'albero sfuma: la copertura dei campioni MSAA segue il suo peso, con un po' di
				// rumore perché quattro campioni non facciano quattro gradini
				.replace(
					'#include <alphatest_fragment>',
					/* glsl */ `#include <alphatest_fragment>
					if ( vFade < 0.999 ) diffuseColor.a = clamp( diffuseColor.a * vFade + ( fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) ) - 0.5 ) * 0.2, 0.0, 1.0 ) * step( 0.004, diffuseColor.a );
					// Senza MSAA la GPU ignora la copertura: usa una soglia stabile per pixel.
					#ifdef ALPHA_TO_COVERAGE
						if ( !uCoverage && diffuseColor.a < fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) ) ) discard;
					#endif`,
				)
				.replace(
					'#include <normal_fragment_maps>',
					/* glsl */ `#include <normal_fragment_maps>
					// fogliame: la normale è scompigliata a ciuffi, così la chioma non prende luce come una superficie liscia
					// i ciuffi si vedono da entrambi i lati, ma la luce la prendono come parte della chioma: niente normale ribaltata
					#ifdef DOUBLE_SIDED
						normal *= faceDirection;
					#endif
					normal = normalize( normal + ( ( fine - 0.5 ) * 1.5 + ( coarse - 0.5 ) * 0.8 ) * ( 1.0 - 0.8 * vBark ) );`,
				);
		});
		const depth = new MeshDepthMaterial();
		depth.onBeforeCompile = (shader) => {
			Object.assign(shader.uniforms, { uEye, uBand });
			shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>${BAND_GLSL}`).replace(
				'#include <begin_vertex>',
				/* glsl */ `#include <begin_vertex>
				#ifdef USE_INSTANCING
					transformed *= step( 0.5, treeWeight( distance( ( modelMatrix * instanceMatrix[ 3 ] ).xyz, uEye ) ) );
				#endif`,
			);
		};
		depth.customProgramCacheKey = () => 'tree-depth';
		return { color, depth, uBand };
	});

	const group = new Group();
	group.name = 'trees';
	const stats = { cells: 0, patches: 0, trees: 0, close: 0 };
	let closeLimit = levels[0].to + 2 * levels[0].blend; // fin dove arriva il livello più vicino
	const cells: Cell[] = [];
	let blocks = 16;
	let heightStep = 0.25;
	let indexed = false;
	let loading = 0;
	let visible = false;
	let settle: (() => void) | null = null;
	let changed = false;

	const m = new Matrix4();
	const p0 = new Vector3();
	const quat = new Quaternion();
	const scale = new Vector3();
	const yAxis = new Vector3(0, 1, 0);
	const ground = (e: number, n: number, out: Vector3) => frame.toLocal(e, n, frame.heightAt(e, n), out);

	void (async () => {
		const attempts = newAttempts();
		for (;;) {
			try {
				const res = await fetchData(frame.dataUrl('trees/index.json'));
				const index = (await res.json()) as TreeIndex;
				if (index.format !== FORMAT) throw new PermanentError(`formato ${index.format}`);
				blocks = index.blocks;
				heightStep = index.heightStep;
				const side = 1000 / blocks;
				for (const id of Object.keys(index.cells)) {
					const [e, n] = id.split('_').map((v) => +v * 1000);
					const cell: Cell = { e, n, sphere: new Sphere(ground(e + 500, n + 500, new Vector3()), 900), state: 'none', attempts: newAttempts(), data: null, offsets: null, patches: [] };
					// zolle di PATCH × PATCH riquadri; la sfera vera arriva con gli alberi
					for (let py = 0; py < blocks; py += PATCH)
						for (let px = 0; px < blocks; px += PATCH) {
							const list: number[] = [];
							for (let y = py; y < py + PATCH; y++) for (let x = px; x < px + PATCH; x++) list.push(y * blocks + x);
							const half = (PATCH * side) / 2;
							cell.patches.push({ sphere: new Sphere(ground(e + px * side + half, n + py * side + half, new Vector3()), half * 1.6), blocks: list, count: 0, meshes: null, close: [], live: 0 });
						}
					cells.push(cell);
				}
				break;
			} catch (err) {
				if (recordFailure(attempts, err)) {
					console.warn(isPermanent(attempts) ? 'Alberi non caricati: esegui "pnpm prepare-data"' : 'Alberi non caricati: riprovo', err);
				}
				indexed = true; // la scena parte lo stesso, senza aspettare gli alberi
				if (isPermanent(attempts)) return;
				await untilRetry(attempts);
			}
		}
		indexed = true;
	})();

	const load = async (cell: Cell) => {
		cell.state = 'loading';
		loading++;
		try {
			const res = await fetchData(frame.dataUrl(`trees/${cell.e / 1000}_${cell.n / 1000}.bin`));
			const data = new Uint8Array(await res.arrayBuffer());
			// in testa quanti alberi ha ogni riquadro, poi tre byte per albero
			const counts = new DataView(data.buffer);
			const offsets = new Uint32Array(blocks * blocks + 1);
			offsets[0] = blocks * blocks * 2;
			for (let i = 0; i < blocks * blocks; i++) offsets[i + 1] = offsets[i] + counts.getUint16(i * 2, true) * 3;
			if (offsets[blocks * blocks] !== data.length) throw new Error('file non valido');
			cell.data = data;
			cell.offsets = offsets;
			for (const patch of cell.patches) patch.count = patch.blocks.reduce((sum, b) => sum + (offsets[b + 1] - offsets[b]) / 3, 0);
			cell.state = 'ready';
			cell.attempts.failures = 0;
			stats.cells++;
		} catch (err) {
			// il km² resta senza alberi finché `update` non lo rimette in coda (vedi src/retry.ts)
			cell.state = 'failed';
			if (recordFailure(cell.attempts, err)) {
				console.warn(`Alberi di ${cell.e / 1000}_${cell.n / 1000} non caricati${isPermanent(cell.attempts) ? '' : ': riprovo'}`, err);
			}
		} finally {
			loading--;
		}
	};

	/** Le istanze di una zolla: un albero per riga del file, posato sul terreno. */
	const build = (cell: Cell, patch: Patch) => {
		const side = 1000 / blocks;
		const data = cell.data!;
		const offsets = cell.offsets!;
		const matrices = new Float32Array(patch.count * 16);
		const info = new Float32Array(patch.count * 3);
		patch.close = [];
		let top = -Infinity;
		let i = 0;
		for (const b of patch.blocks) {
			const be = cell.e + (b % blocks) * side;
			const bn = cell.n + Math.floor(b / blocks) * side;
			const start = i;
			const lo = new Vector3(Infinity, Infinity, Infinity);
			const hi = new Vector3(-Infinity, -Infinity, -Infinity);
			let reach = 0;
			for (let at = offsets[b]; at < offsets[b + 1]; at += 3, i++) {
				const e = be + ((data[at] + 0.5) / 256) * side;
				const n = bn + ((data[at + 1] + 0.5) / 256) * side;
				const height = data[at + 2] * heightStep;
				ground(e, n, p0);
				const h1 = Math.sin(p0.x * 12.9898 + p0.z * 78.233) * 43758.5453;
				const h2 = Math.sin(p0.x * 39.346 + p0.z * 11.135) * 24634.6345;
				const r1 = h1 - Math.floor(h1);
				const r2 = h2 - Math.floor(h2);
				const width = MathUtils.clamp(height * (0.45 + 0.3 * r1), 1.5, 16);
				p0.y -= 0.15;
				m.compose(p0, quat.setFromAxisAngle(yAxis, r2 * Math.PI * 2), scale.set(width, height * (0.9 + 0.2 * r2), width));
				m.toArray(matrices, i * 16);
				info[i * 3] = (e - area.e0) / (area.e1 - area.e0);
				info[i * 3 + 1] = (n - area.n0) / (area.n1 - area.n0);
				info[i * 3 + 2] = r1;
				if (import.meta.env.DEV) top = Math.max(top, p0.y + 1.5 * height);
				lo.min(p0);
				hi.max(p0);
				reach = Math.max(reach, height * 1.1, width);
			}
			if (i > start) patch.close.push({ start, count: i - start, sphere: new Sphere(lo.clone().add(hi).multiplyScalar(0.5), lo.distanceTo(hi) / 2 + reach), mesh: null });
		}
		// i livelli dal secondo in poi condividono matrici e dati delle istanze di tutta la zolla
		const instanceMatrix = new InstancedBufferAttribute(matrices, 16);
		const instanceColor = new InstancedBufferAttribute(info, 3);
		patch.meshes = levels.slice(1).map((level, at) => {
			const li = at + 1;
			const mesh = new InstancedMesh(geometries[li], materials[li].color, patch.count);
			if (import.meta.env.DEV) mesh.userData.top = top;
			mesh.instanceMatrix = instanceMatrix;
			mesh.instanceColor = instanceColor;
			if (at === 0) {
				mesh.computeBoundingSphere();
				patch.sphere = mesh.boundingSphere!;
			} else mesh.boundingSphere = patch.sphere;
			mesh.customDepthMaterial = materials[li].depth;
			mesh.castShadow = level.shadow && farShadows;
			if (mesh.castShadow && shadowShape) {
				// Figlio sul layer delle ombre: eredita visibilità e trasformazioni
				// della zolla. Condivide la matrice delle istanze e la fascia dello shader.
				const shadow = new InstancedMesh(shadowShape, mesh.material, 0);
				shadow.instanceMatrix = mesh.instanceMatrix;
				shadow.count = mesh.count;
				shadow.boundingSphere = mesh.boundingSphere;
				shadow.customDepthMaterial = mesh.customDepthMaterial;
				shadow.castShadow = true;
				shadow.layers.set(1);
				shadow.matrixAutoUpdate = false;
				mesh.castShadow = false;
				mesh.add(shadow);
			}
			mesh.receiveShadow = true;
			mesh.visible = false;
			mesh.matrixAutoUpdate = false;
			group.add(mesh);
			return mesh;
		});
		stats.patches++;
		stats.trees += patch.count;
	};

	/** Il livello più vicino per un riquadro solo: le sue istanze sono un tratto di quelle della zolla. */
	const buildClose = (patch: Patch, block: Close) => {
		const source = patch.meshes![0];
		const mesh = new InstancedMesh(geometries[0], materials[0].color, block.count);
		mesh.instanceMatrix = new InstancedBufferAttribute((source.instanceMatrix.array as Float32Array).subarray(block.start * 16, (block.start + block.count) * 16), 16);
		mesh.instanceColor = new InstancedBufferAttribute((source.instanceColor!.array as Float32Array).subarray(block.start * 3, (block.start + block.count) * 3), 3);
		mesh.boundingSphere = block.sphere;
		mesh.customDepthMaterial = materials[0].depth;
		mesh.castShadow = levels[0].shadow;
		mesh.receiveShadow = true;
		mesh.matrixAutoUpdate = false;
		group.add(mesh);
		block.mesh = mesh;
		patch.live++;
		stats.close++;
	};

	const dropClose = (patch: Patch, block: Close) => {
		group.remove(block.mesh!);
		block.mesh!.dispose();
		block.mesh = null;
		patch.live--;
		stats.close--;
	};

	const hasMeshes = (patch: Patch) => patch.meshes !== null;

	const drop = (patch: Patch) => {
		for (const block of patch.close) if (block.mesh) dropClose(patch, block);
		for (const mesh of patch.meshes!) {
			group.remove(mesh);
			for (const child of mesh.children) (child as InstancedMesh).dispose();
			mesh.dispose();
		}
		patch.meshes = null;
		patch.close = [];
		stats.patches--;
		stats.trees -= patch.count;
	};

	// l'albero di Blender prende il posto del livello più vicino, anche nelle zolle già pronte
	loadTree().then(
		(tree) => {
			changed = true;
			geometries[0].dispose();
			geometries[0] = tree;
			for (const cell of cells) for (const patch of cell.patches) for (const block of patch.close) if (block.mesh) block.mesh.geometry = tree;
		},
		(err) => console.warn('Modello dell\'albero non caricato: restano gli alberi generati', err),
	);

	function setBands(close = closeTo, medium = mediumTo) {
		for (const [i, to] of [close, medium].entries()) {
			const blend = LEVELS[i].blend * to / LEVELS[i].to;
			Object.assign(levels[i], { to, blend });
			materials[i].uBand.value.y = materials[i + 1].uBand.value.x = to;
			materials[i].uBand.value.w = materials[i + 1].uBand.value.z = blend;
		}
		closeLimit = close + 2 * levels[0].blend;
	}
	let blend = 0;
	let initial = true;
	return {
		group,
		stats,
		// Sposta gradualmente i confini per evitare il cambio simultaneo di un intero bosco.
		profile(compact: boolean, msaa: boolean, dt: number) {
			coverage.value = msaa;
			const step = initial ? 1 : MathUtils.clamp(dt, 0, 0.05) / 1.5;
			initial = false;
			const next = MathUtils.clamp(blend + (compact ? step : -step), 0, 1);
			if (next === blend) return;
			blend = next;
			setBands(MathUtils.lerp(closeTo, 90, blend), MathUtils.lerp(mediumTo, 400, blend));
			changed = true;
		},
		// Il benchmark varia una distanza alla volta, sia sulla CPU che negli shader.
		benchmark: import.meta.env.DEV ? {
			materials, range,
			shadowShapes: () => [
				makeTree(0, LUMPS_FULL, 0, true),
				makeTree(0, LUMPS_ONE, 0, true),
			],
			setBands,
		} : undefined,
		/** Si risolve quando gli alberi a portata della camera sono tutti pronti: all'avvio la scena si mostra già con il bosco. */
		whenSettled() {
			return new Promise<void>((resolve) => {
				settle = resolve;
			});
		},
		/** Da chiamare quando la scena diventa visibile: da lì le zolle si preparano poche per frame. */
		reveal() {
			visible = true;
		},
		update() {
			const refresh = changed;
			changed = false;
			if (!indexed) return refresh;
			const cam = camera.position;
			uEye.value.copy(cam);
			const queue: { cell: Cell; d: number }[] = [];
			let pending = 0;
			const start = performance.now();
			let shadows = refresh;
			for (const cell of cells) {
				const d = cell.sphere.center.distanceTo(cam) - cell.sphere.radius;
				if (cell.state === 'failed' && retryDue(cell.attempts, start)) cell.state = 'none'; // è ora di riprovare
				if (cell.state === 'none' && d < range + LOAD_MARGIN) queue.push({ cell, d });
				if ((cell.state === 'none' || cell.state === 'loading') && d < range) pending++;
				if (cell.state !== 'ready') continue;
				// Un teletrasporto può saltare tutta la fascia di rilascio in un frame.
				// Salta i km² lontani solo quando non hanno più istanze da liberare.
				if (d > range + DROP_MARGIN + 400 && !cell.patches.some(hasMeshes)) continue;
				for (const patch of cell.patches) {
					if (!patch.count) continue;
					const center = patch.sphere.center.distanceTo(cam);
					const near = Math.max(0, center - patch.sphere.radius);
					const far = center + patch.sphere.radius;
					if (!patch.meshes) {
						if (near > range + BUILD_MARGIN) continue;
						// a scena visibile poche zolle per frame; prima, tutte quelle che servono
						if (visible && performance.now() - start > BUILD_MS) {
							if (near < range) pending++;
							continue;
						}
						build(cell, patch);
						shadows = true;
					} else if (near > range + DROP_MARGIN) {
						drop(patch);
						continue;
					}
					// dal secondo livello in poi: ogni livello la cui fascia tocca la zolla; dentro, lo shader sceglie albero per albero
					patch.meshes!.forEach((mesh, at) => {
						const from = levels[at];
						const level = levels[at + 1];
						const show = near < Math.min(level.to + 2 * level.blend, range) && far > from.to;
						if (mesh.visible !== show && level.shadow && farShadows) shadows = true;
						mesh.visible = show;
					});
					// il livello più vicino: solo i riquadri che la sua fascia tocca
					if (near < closeLimit || patch.live)
						for (const block of patch.close) {
							const reach = block.sphere.center.distanceTo(cam) - block.sphere.radius;
							if (reach < closeLimit) {
								if (!block.mesh) buildClose(patch, block);
								else if (block.mesh.visible) continue;
								block.mesh!.visible = true;
								shadows = true;
							} else if (block.mesh) {
								if (block.mesh.visible) shadows = true;
								block.mesh.visible = false;
								if (reach > closeLimit + CLOSE_KEEP) dropClose(patch, block);
							}
						}
				}
			}
			// prima i km² più vicini
			if (queue.length && loading < DOWNLOADS) {
				queue.sort((a, b) => a.d - b.d);
				for (const { cell } of queue) {
					if (loading >= DOWNLOADS) break;
					void load(cell);
				}
			}
			if (!pending && settle) {
				settle();
				settle = null;
			}
			return shadows;
		},
		/** Per la durata di `fn` nasconde gli alberi più lontani di `radius` da `from` (riflesso del lago). */
		withNearbyOnly(from: Vector3, radius: number, fn: () => void) {
			const hidden: Mesh[] = [];
			for (const cell of cells)
				for (const patch of cell.patches)
					if (patch.meshes && patch.sphere.center.distanceTo(from) - patch.sphere.radius > radius)
						for (const mesh of [...patch.meshes, ...patch.close.map((block) => block.mesh)])
							if (mesh?.visible) {
								mesh.visible = false;
								hidden.push(mesh);
							}
			try {
				fn();
			} finally {
				for (const mesh of hidden) mesh.visible = true;
			}
		},
	};
}
