// Fondale: edifici e alberi di tutta l'area, calcolati una volta qui invece che nel browser.
//
// I tileset swisstopo hanno un solo livello di dettaglio: da soli, edifici e alberi comparirebbero
// dal nulla man mano che i tile arrivano. Qui si scaricano tutti i tile dell'area e se ne ricava:
//   - buildings/index.json            elenco dei tile per km², con la loro sfera
//   - buildings/far-<E>_<N>.bin       gli edifici del km² con errore massimo di 4 m (da oltre 2 km)
//   - buildings/mid-<E>_<N>.bin       gli stessi con errore massimo di 1 m (da 700 m a 2 km)
//   - trees/index.json, trees/<E>_<N>.bin   posizione e altezza di ogni albero del km²
// La pagina mostra questi dati dal primo frame; lo streaming dei tile completi serve solo da vicino
// (src/backdrop.ts, src/buildingLod.ts, src/trees.ts).
//
// I conti sono gli stessi di src/buildingLod.ts (stesso decoder Draco, stessa geodesia di src/geo.ts):
// l'intonaco di un edificio lontano deve essere quello che avrà da vicino.

import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { GeoFrame } from '../src/geo.ts';

/** Versione del formato dei file: la pagina rifiuta dati con un numero diverso. */
export const BACKDROP_FORMAT = 1;

const BUILDINGS_URL = 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json';
const TREES_URL = 'https://3d.geo.admin.ch/ch.swisstopo.vegetation.3d/v1/tileset.json';
/** Livelli degli edifici: errore massimo in metri, circa un pixel alla distanza da cui si usano. */
const LEVELS = [
	{ name: 'far', error: 4 },
	{ name: 'mid', error: 1 },
];
const STEP = 0.025; // m: passo delle coordinate degli edifici dentro un km²
const ROOF_UP = 0.3; // una faccia è «tetto» se la normale punta in alto più di così (come in src/buildingLod.ts)
const TREE_BLOCKS = 16; // riquadri per lato in ogni km² di alberi: 62.5 m
const TREE_HEIGHT_STEP = 0.25; // m
const DOWNLOADS = 16;

const exists = (p) => access(p).then(() => true, () => false);

// ---------------------------------------------------------------- geodesia dei tileset
const A = 6378137;
const E2 = (1 / 298.257223563) * (2 - 1 / 298.257223563);

/** Coordinate ECEF -> latitudine e longitudine in radianti. */
function geodetic(x, y, z) {
	const p = Math.hypot(x, y);
	let lat = Math.atan2(z, p * (1 - E2));
	for (let i = 0; i < 5; i++) {
		const n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
		lat = Math.atan2(z + E2 * n * Math.sin(lat), p);
	}
	return [lat, Math.atan2(y, x)];
}

/** Rettangolo in latitudine e longitudine (radianti) che contiene l'area LV95. */
function areaBounds(frame) {
	const { area } = frame.meta;
	const rad = Math.PI / 180;
	let lat0 = Infinity, lat1 = -Infinity, lon0 = Infinity, lon1 = -Infinity;
	for (const e of [area.e0, area.e1])
		for (const n of [area.n0, area.n1]) {
			const g = frame.geodetic(e, n);
			lat0 = Math.min(lat0, g.lat * rad);
			lat1 = Math.max(lat1, g.lat * rad);
			lon0 = Math.min(lon0, g.lon * rad);
			lon1 = Math.max(lon1, g.lon * rad);
		}
	return { lat0, lat1, lon0, lon1 };
}

function overlaps(volume, transform, b) {
	if (!volume) return true;
	let lat0, lat1, lon0, lon1;
	if (volume.region) [lon0, lat0, lon1, lat1] = volume.region;
	else if (volume.box) {
		const box = volume.box;
		lat0 = lon0 = Infinity;
		lat1 = lon1 = -Infinity;
		const p = new Vector3();
		for (const sx of [-1, 1])
			for (const sy of [-1, 1])
				for (const sz of [-1, 1]) {
					p.set(
						box[0] + sx * box[3] + sy * box[6] + sz * box[9],
						box[1] + sx * box[4] + sy * box[7] + sz * box[10],
						box[2] + sx * box[5] + sy * box[8] + sz * box[11],
					);
					if (transform) p.applyMatrix4(transform);
					const [lat, lon] = geodetic(p.x, p.y, p.z);
					lat0 = Math.min(lat0, lat);
					lat1 = Math.max(lat1, lat);
					lon0 = Math.min(lon0, lon);
					lon1 = Math.max(lon1, lon);
				}
	} else if (volume.sphere) {
		const p = new Vector3(volume.sphere[0], volume.sphere[1], volume.sphere[2]);
		if (transform) p.applyMatrix4(transform);
		const [lat, lon] = geodetic(p.x, p.y, p.z);
		const r = volume.sphere[3] / A;
		lat0 = lat - r;
		lat1 = lat + r;
		lon0 = lon - r / Math.cos(lat);
		lon1 = lon + r / Math.cos(lat);
	} else return true;
	return !(lon1 < b.lon0 || lon0 > b.lon1 || lat1 < b.lat0 || lat0 > b.lat1);
}

/**
 * Tutti i tile con un contenuto che toccano l'area, con la trasformazione accumulata dei loro antenati.
 * Segue i tileset esterni. `upAxis` è quello del tileset radice, come fa 3d-tiles-renderer.
 */
async function listTiles(rootUrl, bounds, fetchRetry) {
	const tiles = [];
	let upAxis = 'y';
	const visitTileset = async (url, parent, isRoot) => {
		const json = await fetchRetry(url);
		if (isRoot) upAxis = (json.asset?.gltfUpAxis ?? 'y').toLowerCase();
		await visit(json.root, url, parent);
	};
	const visit = async (tile, base, parent) => {
		let transform = parent;
		if (tile.transform) {
			transform = new Matrix4().fromArray(tile.transform);
			if (parent) transform.premultiply(parent);
		}
		if (!overlaps(tile.boundingVolume, transform, bounds)) return;
		const jobs = [];
		const uri = tile.content?.uri ?? tile.content?.url;
		if (uri) {
			const url = new URL(uri, base).href;
			if (/\.json($|\?)/.test(uri)) jobs.push(visitTileset(url, transform, false));
			else tiles.push({ url, transform });
		}
		for (const child of tile.children ?? []) jobs.push(visit(child, base, transform));
		await Promise.all(jobs);
	};
	await visitTileset(rootUrl, null, true);
	tiles.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
	const up = new Matrix4();
	if (upAxis === 'y') up.makeRotationX(Math.PI / 2);
	else if (upAxis === 'x') up.makeRotationY(-Math.PI / 2);
	return { tiles, up };
}

/** Parte dell'indirizzo di un tile che non cambia da una versione dei dati all'altra: senza data e senza estensione. */
function tileKey(url, rootUrl) {
	const base = rootUrl.replace(/[^/]*$/, '');
	return url.slice(base.length).replace(/^\d{6,8}\//, '').replace(/\.\w+$/, '');
}
const tileVersion = (url, rootUrl) => url.slice(rootUrl.replace(/[^/]*$/, '').length).match(/^(\d{6,8})\//)?.[1] ?? '';

// ---------------------------------------------------------------- lettura dei tile
let dracoModule;
/** Il decoder Draco di three.js, lo stesso che usa la pagina: i numeri degli edifici escono identici. */
async function draco() {
	if (!dracoModule) {
		const dir = new URL('../node_modules/three/examples/jsm/libs/draco/gltf/', import.meta.url);
		const source = await readFile(new URL('draco_wasm_wrapper.js', dir), 'utf8');
		// il file è fatto per il browser e per CommonJS: qui gli si dà quello che si aspetta da Node
		const module = { exports: {} };
		new Function('module', 'exports', 'require', '__dirname', source)(module, module.exports, createRequire(import.meta.url), fileURLToPath(dir));
		dracoModule = await module.exports({ wasmBinary: await readFile(new URL('draco_decoder.wasm', dir)) });
	}
	return dracoModule;
}

const text = (bytes, start, length) => new TextDecoder().decode(bytes.subarray(start, start + length));

/** Intestazione comune a b3dm e i3dm: tabella delle caratteristiche (JSON e binario) e corpo. */
function parseTile(bytes, magic) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (text(bytes, 0, 4) !== magic) throw new Error(`non è un file ${magic}`);
	const header = magic === 'i3dm' ? 32 : 28;
	const jsonLength = view.getUint32(12, true);
	const binLength = view.getUint32(16, true);
	const batchLength = view.getUint32(20, true) + view.getUint32(24, true);
	const features = jsonLength ? JSON.parse(text(bytes, header, jsonLength)) : {};
	const binary = bytes.subarray(header + jsonLength, header + jsonLength + binLength);
	const body = bytes.subarray(header + jsonLength + binLength + batchLength);
	return { features, binary, body, embedded: magic === 'i3dm' ? view.getUint32(28, true) === 1 : true };
}

/** I tile dentro un file: uno solo, oppure quelli di un tile composto (cmpt), anche annidati. */
function innerTiles(bytes) {
	if (text(bytes, 0, 4) !== 'cmpt') return [bytes];
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out = [];
	let at = 16;
	for (let i = view.getUint32(12, true); i > 0; i--) {
		const length = view.getUint32(at + 8, true);
		out.push(...innerTiles(bytes.subarray(at, at + length)));
		at += length;
	}
	return out;
}

/** Un valore della tabella delle caratteristiche: scritto nel JSON oppure, con `byteOffset`, nel binario. */
function feature(tile, name, Type, count) {
	const value = tile.features[name];
	if (value === undefined) return null;
	if (Array.isArray(value) || typeof value !== 'object') return value;
	const start = tile.binary.byteOffset + value.byteOffset;
	return new Type(tile.binary.buffer.slice(start, start + count * Type.BYTES_PER_ELEMENT));
}

function parseGlb(glb) {
	const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
	if (text(glb, 0, 4) !== 'glTF') throw new Error('glb non valido');
	const jsonLength = view.getUint32(12, true);
	const json = JSON.parse(text(glb, 20, jsonLength));
	const binStart = 20 + jsonLength;
	const bin = binStart < glb.length ? glb.subarray(binStart + 8, binStart + 8 + view.getUint32(binStart, true)) : new Uint8Array(0);
	return { json, bin };
}

function nodeMatrix(node) {
	if (node.matrix) return new Matrix4().fromArray(node.matrix);
	return new Matrix4().compose(
		new Vector3(...(node.translation ?? [0, 0, 0])),
		new Quaternion(...(node.rotation ?? [0, 0, 0, 1])),
		new Vector3(...(node.scale ?? [1, 1, 1])),
	);
}

/** I nodi con un mesh, nell'ordine in cui three.js li attraversa, con la loro matrice dentro la scena. */
function meshNodes(json) {
	const out = [];
	const visit = (index, parent) => {
		const node = json.nodes[index];
		const matrix = parent.clone().multiply(nodeMatrix(node));
		if (node.mesh !== undefined) out.push({ mesh: json.meshes[node.mesh], matrix });
		for (const child of node.children ?? []) visit(child, matrix);
	};
	for (const index of json.scenes[json.scene ?? 0].nodes) visit(index, new Matrix4());
	return out;
}

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const ARRAYS = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };

/** Un accessor non compresso, come array di numeri. */
function readAccessor({ json, bin }, index) {
	const accessor = json.accessors[index];
	const view = json.bufferViews[accessor.bufferView];
	const size = COMPONENTS[accessor.type];
	const Type = ARRAYS[accessor.componentType];
	const stride = view.byteStride ?? size * Type.BYTES_PER_ELEMENT;
	const data = new DataView(bin.buffer, bin.byteOffset + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0));
	const read = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[accessor.componentType];
	const out = new (accessor.componentType === 5126 ? Float32Array : Uint32Array)(accessor.count * size);
	for (let i = 0; i < accessor.count; i++)
		for (let c = 0; c < size; c++) out[i * size + c] = data[read](i * stride + c * Type.BYTES_PER_ELEMENT, true);
	return out;
}

/** Posizioni, numero dell'edificio e triangoli di una primitiva, compressa con Draco o no. */
async function readPrimitive(glb, primitive) {
	const compressed = primitive.extensions?.KHR_draco_mesh_compression;
	if (!compressed) {
		const position = readAccessor(glb, primitive.attributes.POSITION);
		const batch = primitive.attributes._BATCHID === undefined ? null : Float32Array.from(readAccessor(glb, primitive.attributes._BATCHID));
		const index = primitive.indices === undefined ? Uint32Array.from({ length: position.length / 3 }, (_, i) => i) : Uint32Array.from(readAccessor(glb, primitive.indices));
		return { position, batch, index };
	}
	const d = await draco();
	const view = glb.json.bufferViews[compressed.bufferView];
	const data = glb.bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
	const decoder = new d.Decoder();
	const mesh = new d.Mesh();
	try {
		const status = decoder.DecodeArrayToMesh(new Int8Array(data.buffer, data.byteOffset, data.byteLength), data.byteLength, mesh);
		if (!status.ok() || !mesh.ptr) throw new Error(`Draco: ${status.error_msg()}`);
		const points = mesh.num_points();
		const floats = (id, size) => {
			const bytes = points * size * 4;
			const ptr = d._malloc(bytes);
			decoder.GetAttributeDataArrayForAllPoints(mesh, decoder.GetAttributeByUniqueId(mesh, id), d.DT_FLOAT32, bytes, ptr);
			const out = new Float32Array(d.HEAPF32.buffer, ptr, points * size).slice();
			d._free(ptr);
			return out;
		};
		const position = floats(compressed.attributes.POSITION, 3);
		const batch = compressed.attributes._BATCHID === undefined ? null : floats(compressed.attributes._BATCHID, 1);
		const bytes = mesh.num_faces() * 12;
		const ptr = d._malloc(bytes);
		decoder.GetTrianglesUInt32Array(mesh, bytes, ptr);
		const index = new Uint32Array(d.HEAPF32.buffer, ptr, mesh.num_faces() * 3).slice();
		d._free(ptr);
		return { position, batch, index };
	} finally {
		d.destroy(mesh);
		d.destroy(decoder);
	}
}

// ---------------------------------------------------------------- edifici
/**
 * Gli edifici di un tile b3dm come li prepara BuildingLod.preparePart: posizioni nel sistema del tile
 * (float a 32 bit), poi in quello della scena; per edificio quota della base e numero dell'intonaco.
 */
async function readBuildings(bytes, tileTransform, up, group, frame) {
	const tile = parseTile(bytes, 'b3dm');
	const glb = parseGlb(tile.body);
	const scene = new Matrix4();
	const rtc = feature(tile, 'RTC_CENTER', Float32Array, 3);
	if (rtc) scene.makeTranslation(rtc[0], rtc[1], rtc[2]);
	scene.multiply(up);
	if (tileTransform) scene.premultiply(tileTransform);

	const positions = [];
	const batches = [];
	const indices = [];
	let count = 0;
	const min = new Vector3(Infinity, Infinity, Infinity);
	const max = new Vector3(-Infinity, -Infinity, -Infinity);
	const p = new Vector3();
	for (const { mesh, matrix } of meshNodes(glb.json))
		for (const primitive of mesh.primitives) {
			if ((primitive.mode ?? 4) !== 4 || primitive.attributes.POSITION === undefined) continue;
			const part = await readPrimitive(glb, primitive);
			// il riquadro del tile come lo calcola Box3.setFromObject: quello di ogni mesh, trasformato per spigoli
			const accessor = glb.json.accessors[primitive.attributes.POSITION];
			let lo = accessor.min;
			let hi = accessor.max;
			if (!lo || !hi) {
				lo = [Infinity, Infinity, Infinity];
				hi = [-Infinity, -Infinity, -Infinity];
				for (let i = 0; i < part.position.length; i++) {
					lo[i % 3] = Math.min(lo[i % 3], part.position[i]);
					hi[i % 3] = Math.max(hi[i % 3], part.position[i]);
				}
			}
			const toEcef = scene.clone().multiply(matrix);
			for (const x of [lo[0], hi[0]])
				for (const y of [lo[1], hi[1]])
					for (const z of [lo[2], hi[2]]) {
						p.set(x, y, z).applyMatrix4(toEcef);
						min.min(p);
						max.max(p);
					}
			for (let v = 0; v < part.position.length; v += 3) {
				p.fromArray(part.position, v).applyMatrix4(matrix);
				positions.push(Math.fround(p.x), Math.fround(p.y), Math.fround(p.z));
				batches.push(part.batch ? part.batch[v / 3] : 0);
			}
			for (const i of part.index) indices.push(count + i);
			count += part.position.length / 3;
		}
	if (!count) return null;

	// sfera in coordinate della scena e test «dentro l'area», come in src/buildings.ts
	const center = min.clone().add(max).multiplyScalar(0.5).applyMatrix4(group);
	const radius = max.clone().sub(min).length() / 2;
	const here = frame.toLV95(center.x, center.z);
	if (!frame.contains(here.e, here.n)) return null;

	const toWorld = group.clone().multiply(scene);
	const te = toWorld.elements;
	const world = new Float64Array(count * 3);
	const range = new Map();
	for (let v = 0; v < count; v++) {
		p.fromArray(positions, v * 3).applyMatrix4(toWorld);
		p.toArray(world, v * 3);
		const r = range.get(batches[v]);
		if (!r) range.set(batches[v], { min: p.y, max: p.y });
		else {
			if (p.y < r.min) r.min = p.y;
			if (p.y > r.max) r.max = p.y;
		}
	}
	const seed = te[12] * 0.013 + te[14] * 0.029;
	const buildings = new Map();
	for (const [batch, r] of range) {
		const h = Math.sin(batch * 12.9898 + seed) * 43758.5453;
		buildings.set(batch, { base: Math.fround(r.min), height: Math.fround(r.max - r.min), k: Math.floor(Math.fround(h - Math.floor(h)) * 4096 + 0.5), triangles: [] });
	}
	for (let f = 0; f < indices.length; f += 3) buildings.get(batches[indices[f]]).triangles.push(indices[f], indices[f + 1], indices[f + 2]);
	return { center, radius, e: here.e, n: here.n, positions, world, buildings: [...buildings.values()], triangles: indices.length / 3 };
}

/**
 * Un edificio semplificato: vertici in coordinate della scena e triangoli, con i vertici divisi tra
 * tetto e muro (il colore di un tetto viene dall'ortofoto, quello di un muro dall'intonaco).
 */
function simplify(tile, building, error) {
	// vertici del solo edificio
	const local = new Map();
	const source = [];
	const index = new Uint32Array(building.triangles.length);
	for (let i = 0; i < index.length; i++) {
		const v = building.triangles[i];
		let id = local.get(v);
		if (id === undefined) {
			local.set(v, (id = source.length));
			source.push(v);
		}
		index[i] = id;
	}
	const points = new Float32Array(source.length * 3);
	for (let i = 0; i < source.length; i++) for (let c = 0; c < 3; c++) points[i * 3 + c] = tile.positions[source[i] * 3 + c];
	// salda i vertici con la stessa posizione (le normali piatte li duplicano)
	const remap = MeshoptSimplifier.generatePositionRemap(points, 3);
	for (let i = 0; i < index.length; i++) index[i] = remap[index[i]];
	// i modelli hanno molti bordi aperti: senza Permissive quasi nulla si semplifica
	const [out] = MeshoptSimplifier.simplify(index, points, 3, 0, error, ['ErrorAbsolute', 'Prune', 'Permissive']);

	const vertices = []; // x, y, z, tetto
	const triangles = [];
	const ids = new Map();
	const w = tile.world;
	for (let f = 0; f < out.length; f += 3) {
		const [a, b, c] = [source[out[f]] * 3, source[out[f + 1]] * 3, source[out[f + 2]] * 3];
		const ux = w[b] - w[a], uy = w[b + 1] - w[a + 1], uz = w[b + 2] - w[a + 2];
		const vx = w[c] - w[a], vy = w[c + 1] - w[a + 1], vz = w[c + 2] - w[a + 2];
		const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
		const length = Math.hypot(nx, ny, nz);
		if (!(length > 1e-9)) continue;
		const roof = ny / length > ROOF_UP ? 1 : 0;
		for (const v of [a, b, c]) {
			const key = v * 2 + roof;
			let id = ids.get(key);
			if (id === undefined) {
				ids.set(key, (id = vertices.length / 4));
				vertices.push(w[v], w[v + 1], w[v + 2], roof);
			}
			triangles.push(id);
		}
	}
	return { vertices, triangles };
}

/**
 * Un livello di un tile: gli edifici semplificati uno dopo l'altro, con i triangoli nell'ordine che
 * sfrutta la cache dei vertici della GPU. Per vertice: posizione nella scena, quota della base e altezza
 * dell'edificio, numero dell'intonaco per due più uno se è un tetto.
 */
function tileLevel(tile, error) {
	const position = [];
	const info = [];
	const triangles = [];
	for (const building of tile.buildings) {
		const { vertices, triangles: faces } = simplify(tile, building, error);
		const first = position.length / 3;
		for (let v = 0; v < vertices.length; v += 4) {
			position.push(vertices[v], vertices[v + 1], vertices[v + 2]);
			info.push(building.base, building.height, building.k * 2 + vertices[v + 3]);
		}
		for (const f of faces) triangles.push(first + f);
	}
	const index = Uint32Array.from(triangles);
	if (!index.length) return { position: [], info: [], index };
	const [remap, unique] = MeshoptEncoder.reorderMesh(index, true, false);
	const ordered = { position: new Array(unique * 3), info: new Array(unique * 3), index };
	for (let v = 0; v < remap.length; v++) {
		if (remap[v] === 0xffffffff) continue;
		for (let c = 0; c < 3; c++) {
			ordered.position[remap[v] * 3 + c] = position[v * 3 + c];
			ordered.info[remap[v] * 3 + c] = info[v * 3 + c];
		}
	}
	return ordered;
}

/**
 * Scrive un livello di un km²: intestazione, inizio dei triangoli di ogni tile (nell'ordine di index.json),
 * poi vertici e indici compressi con meshoptimizer, e gzip sopra. Un vertice sono sei numeri a 16 bit:
 * posizione, base e altezza dell'edificio in passi di `step` dall'origine del km², e il numero
 * dell'intonaco con il tetto.
 */
function encodeCell(tiles) {
	let vertexCount = 0;
	let indexCount = 0;
	const origin = [Infinity, Infinity, Infinity];
	const top = [-Infinity, -Infinity, -Infinity];
	for (const { position, info, index } of tiles) {
		vertexCount += position.length / 3;
		indexCount += index.length;
		for (let i = 0; i < position.length; i += 3) {
			origin[1] = Math.min(origin[1], info[i]);
			for (let c = 0; c < 3; c++) {
				origin[c] = Math.min(origin[c], position[i + c]);
				top[c] = Math.max(top[c], position[i + c]);
			}
		}
	}
	if (!indexCount) return null;
	for (let c = 0; c < 3; c++) origin[c] = Math.fround(Math.floor(origin[c]));
	const step = Math.fround(Math.max(STEP, ...top.map((t, c) => (t - origin[c]) / 65535)));
	const quantize = (value) => Math.min(65535, Math.max(0, Math.round(value / step)));
	const data = new Uint16Array(vertexCount * 6);
	const index = new Uint32Array(indexCount);
	const starts = new Uint32Array(tiles.length);
	let v = 0;
	let i = 0;
	tiles.forEach((tile, t) => {
		starts[t] = i;
		const first = v;
		for (let s = 0; s < tile.position.length; s += 3, v++) {
			for (let c = 0; c < 3; c++) data[v * 6 + c] = quantize(tile.position[s + c] - origin[c]);
			data[v * 6 + 3] = quantize(tile.info[s] - origin[1]);
			data[v * 6 + 4] = quantize(tile.info[s + 1]);
			data[v * 6 + 5] = tile.info[s + 2];
		}
		for (const f of tile.index) index[i++] = first + f;
	});
	const vertexBytes = MeshoptEncoder.encodeVertexBuffer(new Uint8Array(data.buffer), vertexCount, 12);
	const indexBytes = MeshoptEncoder.encodeIndexBuffer(new Uint8Array(index.buffer), indexCount, 4);
	const header = new DataView(new ArrayBuffer(40));
	[0x44334243, BACKDROP_FORMAT, vertexCount, indexCount, vertexBytes.length, indexBytes.length].forEach((n, at) => header.setUint32(at * 4, n, true));
	[...origin, step].forEach((n, at) => header.setFloat32(24 + at * 4, n, true));
	const file = new Uint8Array(40 + starts.byteLength + vertexBytes.length + indexBytes.length);
	file.set(new Uint8Array(header.buffer));
	file.set(new Uint8Array(starts.buffer), 40);
	file.set(vertexBytes, 40 + starts.byteLength);
	file.set(indexBytes, 40 + starts.byteLength + vertexBytes.length);
	// GitHub Pages non comprime i file binari: gzip qui, la pagina lo apre con DecompressionStream
	return { file: gzipSync(file, { level: 9 }), vertices: vertexCount, triangles: indexCount / 3 };
}

/** Intreccia i bit di due numeri: i tile vicini sul terreno restano vicini nell'elenco. */
function morton(x, y) {
	let out = 0;
	for (let bit = 0; bit < 12; bit++) out += ((x >> bit) & 1) * 4 ** bit + ((y >> bit) & 1) * 2 * 4 ** bit;
	return out;
}

async function buildBuildings({ frame, out, cache, force, fetchRetry, pool, bounds, group }) {
	const dir = `${out}/buildings`;
	if (!force && (await exists(`${dir}/index.json`))) {
		const index = JSON.parse(await readFile(`${dir}/index.json`, 'utf8'));
		if (index.format === BACKDROP_FORMAT) {
			console.log('edifici del fondale: già presenti');
			return;
		}
	}
	console.log('edifici del fondale: cerco i tile swissBUILDINGS3D…');
	await Promise.all([MeshoptSimplifier.ready, MeshoptEncoder.ready]);
	const { tiles, up } = await listTiles(BUILDINGS_URL, bounds, fetchRetry);
	const leaves = tiles.filter((t) => /\.b3dm($|\?)/.test(t.url));
	await mkdir(`${cache}/buildings`, { recursive: true });
	await rm(dir, { recursive: true, force: true });
	await mkdir(dir, { recursive: true });

	const { area } = frame.meta;
	const cells = new Map();
	let done = 0;
	let full = 0;
	await pool(leaves, DOWNLOADS, async (leaf) => {
		const key = tileKey(leaf.url, BUILDINGS_URL);
		const file = `${cache}/buildings/${tileVersion(leaf.url, BUILDINGS_URL)}_${key.replaceAll('/', '_')}.b3dm`;
		let bytes;
		if (await exists(file)) bytes = await readFile(file);
		else {
			bytes = await fetchRetry(leaf.url, 'bin');
			await writeFile(file, bytes);
		}
		const tile = await readBuildings(bytes, leaf.transform, up, group, frame);
		if (++done % 500 === 0) console.log(`  ${done} / ${leaves.length} tile`);
		if (!tile) return;
		full += tile.triangles;
		const levels = LEVELS.map(({ error }) => tileLevel(tile, error));
		const id = `${Math.floor(Math.min(tile.e, area.e1 - 1) / 1000)}_${Math.floor(Math.min(tile.n, area.n1 - 1) / 1000)}`;
		let cell = cells.get(id);
		if (!cell) cells.set(id, (cell = { id, tiles: [] }));
		cell.tiles.push({ key, sphere: [tile.center.x, tile.center.y, tile.center.z, tile.radius], levels });
	});

	// Dentro un km² i tile sono in ordine di posizione: quelli che da vicino lasciano il posto ai tile
	// completi sono contigui, e il resto del km² si disegna in poche chiamate.
	const list = [...cells.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
	let slot = 0;
	const totals = LEVELS.map(() => ({ bytes: 0, triangles: 0 }));
	const index = { format: BACKDROP_FORMAT, source: BUILDINGS_URL, version: tileVersion(leaves[0]?.url ?? '', BUILDINGS_URL), levels: {}, tiles: 0, cells: [] };
	for (const level of LEVELS) index.levels[level.name] = level.error;
	for (const cell of list) {
		const order = (t) => morton(Math.floor((t.sphere[0] + 20000) / 30), Math.floor((t.sphere[2] + 20000) / 30));
		cell.tiles.sort((a, b) => order(a) - order(b) || (a.key < b.key ? -1 : 1));
		slot += cell.tiles.length;
		const entry = { id: cell.id, tiles: cell.tiles.map((t) => [t.key, ...t.sphere.map((n) => Math.round(n * 100) / 100)]) };
		for (const [l, level] of LEVELS.entries()) {
			const encoded = encodeCell(cell.tiles.map((t) => t.levels[l]));
			entry[level.name] = encoded ? encoded.triangles : 0;
			if (!encoded) continue;
			await writeFile(`${dir}/${level.name}-${cell.id}.bin`, encoded.file);
			totals[l].bytes += encoded.file.length;
			totals[l].triangles += encoded.triangles;
		}
		index.cells.push(entry);
	}
	index.tiles = slot;
	await writeFile(`${dir}/index.json`, JSON.stringify(index));
	console.log(
		`edifici del fondale: ${slot} tile in ${list.length} km², ${(full / 1e6).toFixed(1)} milioni di triangoli completi; ` +
			LEVELS.map((l, i) => `${l.name} (${l.error} m) ${(totals[i].triangles / 1e3).toFixed(0)} mila triangoli, ${(totals[i].bytes / 1e6).toFixed(1)} MB`).join('; '),
	);
}

// ---------------------------------------------------------------- alberi
/** Quanto è alto, in unità del modello, l'albero a cui rimanda un tile i3dm: l'altezza di un albero è questa per la sua scala. */
const modelHeights = new Map();
function modelHeight(url, fetchRetry) {
	let height = modelHeights.get(url);
	if (!height) {
		height = fetchRetry(url, 'bin').then((bytes) => {
			// come in src/trees.ts prima del fondale: il primo mesh della scena, lungo il suo asse y
			const [first] = meshNodes(parseGlb(bytes).json);
			const e = first.matrix.elements;
			return Math.hypot(e[4], e[5], e[6]);
		});
		modelHeights.set(url, height);
	}
	return height;
}

async function buildTrees({ frame, out, cache, force, fetchRetry, pool, bounds, group }) {
	const dir = `${out}/trees`;
	if (!force && (await exists(`${dir}/index.json`))) {
		const index = JSON.parse(await readFile(`${dir}/index.json`, 'utf8'));
		if (index.format === BACKDROP_FORMAT) {
			console.log('alberi del fondale: già presenti');
			return;
		}
	}
	console.log('alberi del fondale: cerco i tile della vegetazione…');
	const { tiles } = await listTiles(TREES_URL, bounds, fetchRetry);
	const leaves = tiles.filter((t) => /\.i3dm($|\?)/.test(t.url));
	await mkdir(`${cache}/trees`, { recursive: true });
	await rm(dir, { recursive: true, force: true });
	await mkdir(dir, { recursive: true });

	const { area } = frame.meta;
	const side = 1000 / TREE_BLOCKS;
	const cells = new Map(); // id -> un elenco di alberi per riquadro
	const p = new Vector3();
	let done = 0;
	await pool(leaves, DOWNLOADS, async (leaf) => {
		const file = `${cache}/trees/${tileVersion(leaf.url, TREES_URL)}_${tileKey(leaf.url, TREES_URL).replaceAll('/', '_')}.i3dm`;
		let bytes;
		if (await exists(file)) bytes = await readFile(file);
		else {
			bytes = await fetchRetry(leaf.url, 'bin');
			await writeFile(file, bytes);
		}
		const seen = new Set();
		for (const inner of innerTiles(bytes)) {
			if (text(inner, 0, 4) !== 'i3dm') continue;
			const tile = parseTile(inner, 'i3dm');
			const count = tile.features.INSTANCES_LENGTH;
			let position = feature(tile, 'POSITION', Float32Array, count * 3);
			if (!position) {
				const quantized = feature(tile, 'POSITION_QUANTIZED', Uint16Array, count * 3);
				const offset = feature(tile, 'QUANTIZED_VOLUME_OFFSET', Float32Array, 3);
				const scale = feature(tile, 'QUANTIZED_VOLUME_SCALE', Float32Array, 3);
				position = Float64Array.from(quantized, (q, i) => offset[i % 3] + (q / 65535) * scale[i % 3]);
			}
			const scale = feature(tile, 'SCALE', Float32Array, count);
			const stretch = feature(tile, 'SCALE_NON_UNIFORM', Float32Array, count * 3);
			const rtc = feature(tile, 'RTC_CENTER', Float32Array, 3) ?? [0, 0, 0];
			// dopo la rotazione che mette in piedi il modello, la sua altezza corre lungo l'asse z dell'istanza
			const unit = tile.embedded
				? Math.hypot(...meshNodes(parseGlb(tile.body).json)[0].matrix.elements.slice(4, 7))
				: await modelHeight(new URL(text(tile.body, 0, tile.body.length).replace(/\0+$/, '').trim(), leaf.url).href, fetchRetry);
			const toWorld = leaf.transform ? group.clone().multiply(leaf.transform) : group;
			for (let i = 0; i < count; i++) {
				p.set(position[i * 3] + rtc[0], position[i * 3 + 1] + rtc[1], position[i * 3 + 2] + rtc[2]).applyMatrix4(toWorld);
				const height = unit * (scale ? scale[i] : 1) * (stretch ? stretch[i * 3 + 2] : 1);
				const { e, n } = frame.toLV95(p.x, p.z);
				if (!(height > 1) || e < area.e0 || e >= area.e1 || n < area.n0 || n >= area.n1) continue;
				// due alberi nello stesso punto: se ne tiene uno
				const spot = `${Math.round(e * 4)},${Math.round(n * 4)}`;
				if (seen.has(spot)) continue;
				seen.add(spot);
				const id = `${Math.floor(e / 1000)}_${Math.floor(n / 1000)}`;
				let blocks = cells.get(id);
				if (!blocks) cells.set(id, (blocks = Array.from({ length: TREE_BLOCKS * TREE_BLOCKS }, () => [])));
				const x = (e % 1000) / side;
				const y = (n % 1000) / side;
				blocks[Math.floor(y) * TREE_BLOCKS + Math.floor(x)].push(
					Math.floor((x % 1) * 256),
					Math.floor((y % 1) * 256),
					Math.min(255, Math.max(1, Math.round(height / TREE_HEIGHT_STEP))),
				);
			}
		}
		if (++done % 500 === 0) console.log(`  ${done} / ${leaves.length} tile`);
	});

	const index = { format: BACKDROP_FORMAT, source: TREES_URL, version: tileVersion(leaves[0]?.url ?? '', TREES_URL), blocks: TREE_BLOCKS, heightStep: TREE_HEIGHT_STEP, trees: 0, cells: {} };
	let size = 0;
	for (const id of [...cells.keys()].sort()) {
		const blocks = cells.get(id);
		const count = blocks.reduce((sum, b) => sum + b.length / 3, 0);
		// quanti alberi in ogni riquadro (da sud-ovest, per righe), poi tre byte per albero: est, nord, altezza
		const file = new Uint8Array(blocks.length * 2 + count * 3);
		const counts = new DataView(file.buffer);
		let at = blocks.length * 2;
		blocks.forEach((b, i) => {
			if (b.length / 3 > 65535) throw new Error(`troppi alberi in un riquadro di ${id}`);
			counts.setUint16(i * 2, b.length / 3, true);
			file.set(b, at);
			at += b.length;
		});
		await writeFile(`${dir}/${id}.bin`, file);
		index.cells[id] = count;
		index.trees += count;
		size += file.length;
	}
	await writeFile(`${dir}/index.json`, JSON.stringify(index));
	console.log(`alberi del fondale: ${index.trees} alberi in ${cells.size} km², ${(size / 1e6).toFixed(1)} MB`);
}

/**
 * Prepara edifici e alberi del fondale di una città. `meta` e `heights` sono quelli appena scritti in
 * meta.json e terrain.dem; `fetchRetry` e `pool` sono gli stessi di prepare-data.mjs.
 */
export async function buildBackdrop({ meta, heights, out, cache, force, fetchRetry, pool }) {
	const frame = new GeoFrame(meta, heights, `${out}/`);
	// stessa matrice che la pagina dà ai tileset: ECEF -> scena, più l'ondulazione del geoide
	const group = new Matrix4().makeTranslation(0, frame.geoidOffset, 0).multiply(frame.ecefToLocal);
	const context = { frame, out, cache, force, fetchRetry, pool, bounds: areaBounds(frame), group };
	await buildBuildings(context);
	await buildTrees(context);
}
