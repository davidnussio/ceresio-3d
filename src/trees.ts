import {
	BufferAttribute,
	BufferGeometry,
	CylinderGeometry,
	DataTexture,
	DoubleSide,
	BackSide,
	Group,
	IcosahedronGeometry,
	InstancedBufferAttribute,
	InstancedMesh,
	LinearFilter,
	LinearMipmapLinearFilter,
	MathUtils,
	Matrix4,
	type Mesh,
	MeshStandardMaterial,
	type Object3D,
	type PerspectiveCamera,
	Quaternion,
	RGBAFormat,
	Sphere,
	SRGBColorSpace,
	type Texture,
	Vector3,
	type WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Lit } from './atmosphere';
import type { GeoFrame } from './geo';
import treeUrl from './models/albero.glb?url';
import { ORTHO_GLSL, type Ortho } from './ortho';
import { createTiles } from './tiles';

/**
 * Alberi: posizione e altezza vengono dal tileset swisstopo della vegetazione (un albero per
 * istanza, anche nei boschi). Il modello swisstopo è schematico, quindi dei tile si tengono
 * solo le istanze e si disegnano chiome proprie, colorate con l'ortofoto nel punto in cui
 * sta l'albero: dall'alto il bosco resta quello della foto, di lato acquista volume e ombre.
 *
 * Da vicino l'albero è quello modellato in Blender (scripts/blender/modelli.py): tronco con i rami,
 * sei masse di fogliame e i ciuffi che ne escono. Più lontano, e finché il modello non è arrivato,
 * valgono gli alberi costruiti qui da makeTree.
 */
const TREES_URL = 'https://3d.geo.admin.ch/ch.swisstopo.vegetation.3d/v1/tileset.json';
const TILESET_ERROR = 54.7; // errore geometrico dei nodi del tileset, uguale a tutti i livelli
const RANGE = 2200; // m: oltre, il bosco è solo ortofoto
/** Masse di fogliame della chioma: centro, raggio orizzontale e verticale (albero alto 1, largo 1). */
const LUMPS_FULL = [
	[0.02, 0.58, 0, 0.36, 0.3],
	[0.2, 0.5, 0.1, 0.27, 0.2],
	[-0.18, 0.52, 0.15, 0.27, 0.2],
	[-0.05, 0.5, -0.22, 0.28, 0.2],
	[-0.03, 0.8, 0, 0.27, 0.2],
];
const LUMPS_ONE = [[0, 0.63, 0, 0.5, 0.37]];

/** Livelli di dettaglio della chioma: distanza d'ingresso e suddivisioni dell'icosaedro. */
const LEVELS = [
	{ from: 0, detail: 1, lumps: LUMPS_FULL, cards: 80, trunk: true, shadow: true },
	{ from: 130, detail: 1, lumps: LUMPS_ONE, cards: 18, trunk: true, shadow: true },
	{ from: 700, detail: 0, lumps: LUMPS_ONE, cards: 0, trunk: false, shadow: false },
];
/** Punto opaco della texture delle foglie, usato da masse e tronco. */
const SOLID_UV = 0.5;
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
	const base = [112, 122, 100];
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
const HYSTERESIS = 30;

interface TileTrees {
	meshes: InstancedMesh[];
	sphere: Sphere;
	level: number;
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
	const g = new BufferGeometry();
	g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
	g.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3));
	g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
	const bark = new Uint8Array(positions.length / 3);
	if (barkFrom < bark.length) bark.fill(1, barkFrom);
	g.setAttribute('aBark', new BufferAttribute(bark, 1));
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

export function createTrees(frame: GeoFrame, camera: PerspectiveCamera, renderer: WebGLRenderer, lit: Lit, ortho: Ortho) {
	const tiles = createTiles(TREES_URL);
	tiles.setCamera(camera);
	// stessa correzione degli edifici: quota LN02 usata come quota ellissoidica
	tiles.group.matrixAutoUpdate = false;
	tiles.group.matrix.makeTranslation(0, frame.geoidOffset, 0).multiply(frame.ecefToLocal);
	tiles.group.matrixWorldNeedsUpdate = true;

	const resize = () => {
		tiles.setResolutionFromRenderer(camera, renderer);
		// i tile si caricano quando l'errore del nodo padre, proiettato, supera questa soglia: cioè entro RANGE
		const px = renderer.domElement.height / (2 * Math.tan(MathUtils.degToRad(camera.fov) / 2));
		tiles.errorTarget = (TILESET_ERROR * px) / RANGE;
	};
	resize();

	const geometries = LEVELS.map((l) => makeTree(l.detail, l.lumps, l.cards, l.trunk));
	const { area } = frame.meta;
	const treeMaterial = new MeshStandardMaterial({
		roughness: 0.92,
		metalness: 0,
		map: makeLeafTexture(renderer.capabilities.getMaxAnisotropy()),
		// i ciuffi sono ritagliati dalla trasparenza della texture; con l'MSAA il bordo resta morbido
		alphaTest: 0.35,
		alphaToCoverage: true,
		side: DoubleSide,
		shadowSide: BackSide,
	});
	const material = lit(treeMaterial, 'tree', (shader) => {
		Object.assign(shader.uniforms, ortho.uniforms);
		shader.vertexShader = shader.vertexShader
			.replace('#include <common>', '#include <common>\nattribute float aBark;\nvarying vec3 vObj;\nvarying float vBark;')
			.replace('#include <begin_vertex>', '#include <begin_vertex>\nvObj = position;\nvBark = aBark;');
		shader.fragmentShader = shader.fragmentShader
			.replace('#include <common>', `#include <common>\nvarying vec3 vObj;\nvarying float vBark;\n${ORTHO_GLSL}`)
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

	const group = new Group();
	group.name = 'trees';
	const stats = { tiles: 0, trees: 0 };
	const loaded = new Set<TileTrees>();

	const world = new Matrix4();
	const m = new Matrix4();
	const p0 = new Vector3();
	const p1 = new Vector3();
	const quat = new Quaternion();
	const scale = new Vector3();
	const yAxis = new Vector3(0, 1, 0);

	tiles.addEventListener('load-model', ({ scene }) => {
		scene.updateMatrixWorld(true);
		// Ogni modello ha due mesh (tronco e chioma) con le stesse istanze: si tiene una posizione sola.
		const seen = new Set<string>();
		const items: number[] = []; // x, z, altezza
		const originals: InstancedMesh[] = [];
		scene.traverse((o: Object3D) => {
			const im = o as InstancedMesh;
			if (!im.isInstancedMesh) return;
			originals.push(im);
			world.multiplyMatrices(tiles.group.matrix, im.matrixWorld);
			for (let i = 0; i < im.count; i++) {
				im.getMatrixAt(i, m);
				m.premultiply(world);
				p0.setFromMatrixPosition(m);
				const key = `${Math.round(p0.x * 4)},${Math.round(p0.z * 4)}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const height = p1.set(0, 1, 0).applyMatrix4(m).distanceTo(p0);
				const { e, n } = frame.toLV95(p0.x, p0.z);
				if (frame.contains(e, n) && height > 1) items.push(p0.x, p0.z, height);
			}
		});
		// il modello swisstopo non serve più
		for (const im of originals) {
			im.removeFromParent();
			im.geometry.dispose();
			for (const mat of Array.isArray(im.material) ? im.material : [im.material]) {
				const map = (mat as MeshStandardMaterial).map as Texture | null;
				(map?.image as ImageBitmap | undefined)?.close?.();
				map?.dispose();
				mat.dispose();
			}
			im.dispose();
		}
		const count = items.length / 3;
		if (!count) return;

		const matrices = new Float32Array(count * 16);
		const data = new Float32Array(count * 3);
		for (let i = 0; i < count; i++) {
			const x = items[i * 3];
			const z = items[i * 3 + 1];
			const height = items[i * 3 + 2];
			const h1 = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
			const h2 = Math.sin(x * 39.346 + z * 11.135) * 24634.6345;
			const r1 = h1 - Math.floor(h1);
			const r2 = h2 - Math.floor(h2);
			const width = MathUtils.clamp(height * (0.45 + 0.3 * r1), 1.5, 16);
			p0.set(x, frame.groundY(x, z) - 0.15, z);
			m.compose(p0, quat.setFromAxisAngle(yAxis, r2 * Math.PI * 2), scale.set(width, height * (0.9 + 0.2 * r2), width));
			m.toArray(matrices, i * 16);
			const { e, n } = frame.toLV95(x, z);
			data[i * 3] = (e - area.e0) / (area.e1 - area.e0);
			data[i * 3 + 1] = (n - area.n0) / (area.n1 - area.n0);
			data[i * 3 + 2] = r1;
		}
		// i tre livelli condividono matrici e dati delle istanze
		const instanceMatrix = new InstancedBufferAttribute(matrices, 16);
		const instanceColor = new InstancedBufferAttribute(data, 3);
		let sphere: Sphere | null = null;
		const meshes = LEVELS.map((level, li) => {
			const mesh = new InstancedMesh(geometries[li], material, count);
			mesh.instanceMatrix = instanceMatrix;
			mesh.instanceColor = instanceColor;
			if (!sphere) {
				mesh.computeBoundingSphere();
				sphere = mesh.boundingSphere!;
			} else mesh.boundingSphere = sphere;
			mesh.castShadow = level.shadow;
			mesh.receiveShadow = true;
			mesh.visible = false;
			mesh.matrixAutoUpdate = false;
			group.add(mesh);
			return mesh;
		});
		const entry: TileTrees = { meshes, sphere: sphere!, level: -1 };
		scene.userData.trees = entry;
		loaded.add(entry);
		stats.tiles++;
		stats.trees += count;
	});

	tiles.addEventListener('dispose-model', ({ scene }) => {
		const t = scene.userData.trees as TileTrees | undefined;
		if (!t) return;
		for (const mesh of t.meshes) {
			group.remove(mesh);
			mesh.dispose();
		}
		loaded.delete(t);
		stats.tiles--;
		stats.trees -= t.meshes[0].count;
		delete scene.userData.trees;
	});

	const each = (fn: (t: TileTrees) => void) => loaded.forEach(fn);

	// l'albero di Blender prende il posto del livello più vicino, anche nei tile già arrivati
	let changed = false;
	loadTree().then(
		(tree) => {
			changed = true;
			geometries[0].dispose();
			geometries[0] = tree;
			each((t) => (t.meshes[0].geometry = tree));
		},
		(err) => console.warn('Modello dell\'albero non caricato: restano gli alberi generati', err),
	);

	return {
		tiles,
		group,
		stats,
		resize,
		update() {
			tiles.update();
			const cam = camera.position;
			each((t) => {
				const d = Math.max(0, t.sphere.center.distanceTo(cam) - t.sphere.radius);
				let level = -1;
				if (d < RANGE + (t.level >= 0 ? HYSTERESIS : -HYSTERESIS)) {
					level = 0;
					for (let l = LEVELS.length - 1; l > 0; l--)
						if (d > LEVELS[l].from + (l > t.level ? HYSTERESIS : -HYSTERESIS)) {
							level = l;
							break;
						}
				}
				if (level !== t.level) {
					changed = true;
					t.meshes.forEach((mesh, l) => (mesh.visible = l === level));
					t.level = level;
				}
			});
			const refresh = changed;
			changed = false;
			return refresh;
		},
		/** Per la durata di `fn` nasconde gli alberi più lontani di `radius` da `from` (riflesso del lago). */
		withNearbyOnly(from: Vector3, radius: number, fn: () => void) {
			const hidden: Mesh[] = [];
			each((t) => {
				const mesh = t.meshes[t.level];
				if (mesh?.visible && t.sphere.center.distanceTo(from) - t.sphere.radius > radius) {
					mesh.visible = false;
					hidden.push(mesh);
				}
			});
			try {
				fn();
			} finally {
				for (const mesh of hidden) mesh.visible = true;
			}
		},
	};
}
