#!/usr/bin/env node
// Aggiunge uno scheletro e delle animazioni a un modello .glb di una persona in piedi, senza altri programmi.
//
//   node scripts/anima-modello.mjs persona.glb --cammina --balla
//
// Il modello di partenza è una mesh ferma (per esempio generata da una foto): lo script ne legge la forma a
// fette orizzontali, ci mette dentro uno scheletro (bacino, schiena, petto, testa, due gambe da tre ossa),
// calcola quanto ogni vertice segue ogni osso e scrive le animazioni scelte come clip glTF.
// Le braccia non hanno ossa proprie: seguono il busto. Vedi «Animare una persona» nel README.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

const CLIPS = {
	cammina: 'Cammina',
	balla: 'Balla',
	saluta: 'Saluta',
	canta: 'Canta',
	'canta-e-balla': 'CantaBalla',
};
const HELP = `Uso: node scripts/anima-modello.mjs <persona.glb> [animazioni] [opzioni]

Animazioni (nell'ordine scritto; la prima è quella che parte nell'app, K passa alla successiva):
  --cammina         camminata sul posto
  --balla           ballo: molleggio, anche e busto a tempo
  --saluta          inchino di saluto (le braccia non hanno ossa: niente mano alzata)
  --canta           testa alta che ondeggia, petto che respira
  --canta-e-balla   corpo del ballo, testa e petto del canto
  --tutte           tutte e cinque (anche senza nessuna scelta)

Opzioni:
  -o, --uscita <file>   file da scrivere (senza: <nome>-animato.glb accanto all'originale)
  --sovrascrivi         scrive sul file di partenza
  --davanti <+z|-z>     verso in cui guarda la persona (senza: si deduce dalle punte dei piedi)
  --aiuto               questo testo`;

// ------------------------------------------------------------ argomenti

const args = process.argv.slice(2);
const chosen = [];
let input;
let output;
let overwrite = false;
let facing = 0;
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === '--aiuto' || a === '-h' || a === '--help') stop(HELP, 0);
	else if (a === '--tutte') chosen.push(...Object.keys(CLIPS));
	else if (a.startsWith('--') && a.slice(2) in CLIPS) chosen.push(a.slice(2));
	else if (a === '-o' || a === '--uscita') output = args[++i];
	else if (a === '--sovrascrivi') overwrite = true;
	else if (a === '--davanti') facing = { '+z': 1, '-z': -1 }[args[++i]] ?? stop('--davanti vuole +z o -z');
	else if (a.startsWith('-')) stop(`Opzione sconosciuta: ${a}\n\n${HELP}`);
	else if (input) stop('Un solo file alla volta');
	else input = a;
}
if (!input) stop(HELP);
const clipKeys = [...new Set(chosen.length ? chosen : Object.keys(CLIPS))];
input = resolve(input);
output = overwrite ? input : resolve(output ?? join(dirname(input), `${basename(input, extname(input))}-animato.glb`));
if (output === input && !overwrite) stop('Il file di uscita è quello di partenza: per volerlo davvero usa --sovrascrivi');

function stop(message, code = 1) {
	(code ? console.error : console.log)(message);
	process.exit(code);
}

// ------------------------------------------------------------ lettura del .glb

const file = readFileSync(input);
if (file.readUInt32LE(0) !== 0x46546c67) stop('Non è un file .glb (glTF binario)');
const jsonLength = file.readUInt32LE(12);
const gltf = JSON.parse(file.subarray(20, 20 + jsonLength).toString('utf8'));
const binStart = 20 + jsonLength + 8;
const bin = file.length > binStart ? file.subarray(binStart, binStart + file.readUInt32LE(binStart - 8)) : Buffer.alloc(0);

if (gltf.skins?.length) stop('Il modello ha già uno scheletro: questo script parte da una mesh ferma');
const packed = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_mesh_quantization'];
if (gltf.extensionsUsed?.some((e) => packed.includes(e))) stop('Il modello è compresso (Draco, meshopt o quote a interi): serve la versione non compressa');

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** a · b, matrici 4×4 per colonne come in glTF. */
function multiply(a, b) {
	const o = new Array(16);
	for (let c = 0; c < 4; c++)
		for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
	return o;
}
function localMatrix(node) {
	if (node.matrix) return node.matrix;
	const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
	const [sx, sy, sz] = node.scale ?? [1, 1, 1];
	const [tx, ty, tz] = node.translation ?? [0, 0, 0];
	return [
		(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
		2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
		2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
		tx, ty, tz, 1,
	];
}

/** Nodi con una mesh nella scena, ognuno con la sua matrice nel mondo. */
const meshNodes = [];
(function walk(indices, parent) {
	for (const i of indices) {
		const node = gltf.nodes[i];
		const world = multiply(parent, localMatrix(node));
		if (node.mesh !== undefined) meshNodes.push({ node, world });
		if (node.children) walk(node.children, world);
	}
})(gltf.scenes[gltf.scene ?? 0].nodes, identity());

const COMPONENT = { 5121: [Uint8Array, 1], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const WIDTH = { SCALAR: 1, VEC3: 3, VEC4: 4, MAT4: 16 };
/** Valori di un accessor come array normale di numeri (copia: i dati nel file possono essere intercalati). */
function read(index) {
	const acc = gltf.accessors[index];
	if (acc.sparse || acc.bufferView === undefined) stop('Accessor sparsi non gestiti');
	const view = gltf.bufferViews[acc.bufferView];
	const [Type, size] = COMPONENT[acc.componentType] ?? stop(`Tipo di dato non gestito: ${acc.componentType}`);
	const width = WIDTH[acc.type];
	const stride = view.byteStride ?? size * width;
	const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const out = new (Type === Float32Array ? Float32Array : Uint32Array)(acc.count * width);
	const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
	const get = { 5121: 'getUint8', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[acc.componentType];
	for (let i = 0; i < acc.count; i++) for (let k = 0; k < width; k++) out[i * width + k] = data[get](start + i * stride + k * size, true);
	return out;
}

/** Ogni primitiva a triangoli con i vertici già nel mondo. */
const parts = [];
for (const { node, world } of meshNodes) {
	for (const primitive of gltf.meshes[node.mesh].primitives) {
		if ((primitive.mode ?? 4) !== 4) continue;
		if (gltf.accessors[primitive.attributes.POSITION].componentType !== 5126) stop('Posizioni non in virgola mobile: non gestite');
		const local = read(primitive.attributes.POSITION);
		const position = new Float32Array(local.length);
		for (let i = 0; i < local.length; i += 3) {
			const [x, y, z] = [local[i], local[i + 1], local[i + 2]];
			position[i] = world[0] * x + world[4] * y + world[8] * z + world[12];
			position[i + 1] = world[1] * x + world[5] * y + world[9] * z + world[13];
			position[i + 2] = world[2] * x + world[6] * y + world[10] * z + world[14];
		}
		parts.push({ node, world, primitive, position, index: primitive.indices === undefined ? null : read(primitive.indices) });
	}
}
if (!parts.length) stop('Nel modello non ci sono mesh a triangoli');

// ------------------------------------------------------------ forma della persona, a fette

let y0 = Infinity;
let y1 = -Infinity;
for (const { position } of parts)
	for (let i = 1; i < position.length; i += 3) {
		y0 = Math.min(y0, position[i]);
		y1 = Math.max(y1, position[i]);
	}
const H = y1 - y0;
const SLICES = 240;
const at = (fraction) => y0 + fraction * H; // quota a una frazione dell'altezza

/** Per ogni fetta gli intervalli in x toccati dai triangoli che la attraversano, con il loro intervallo in z. */
const slices = Array.from({ length: SLICES }, () => []);
for (const { position, index } of parts) {
	const count = index ? index.length : position.length / 3;
	for (let t = 0; t < count; t += 3) {
		const tri = [0, 1, 2].map((k) => (index ? index[t + k] : t + k) * 3);
		const ys = tri.map((v) => position[v + 1]);
		const first = Math.max(0, Math.ceil(((Math.min(...ys) - y0) / H) * SLICES - 0.5));
		const last = Math.min(SLICES - 1, Math.floor(((Math.max(...ys) - y0) / H) * SLICES - 0.5));
		for (let s = first; s <= last; s++) {
			const y = y0 + ((s + 0.5) / SLICES) * H;
			let [xa, xb, za, zb] = [Infinity, -Infinity, Infinity, -Infinity];
			for (let k = 0; k < 3; k++) {
				const a = tri[k];
				const b = tri[(k + 1) % 3];
				const [ya, yb] = [position[a + 1], position[b + 1]];
				if (ya === yb || (ya - y) * (yb - y) > 0) continue;
				const f = (y - ya) / (yb - ya);
				const x = position[a] + (position[b] - position[a]) * f;
				const z = position[a + 2] + (position[b + 2] - position[a + 2]) * f;
				xa = Math.min(xa, x);
				xb = Math.max(xb, x);
				za = Math.min(za, z);
				zb = Math.max(zb, z);
			}
			if (xa <= xb) slices[s].push([xa, xb, za, zb]);
		}
	}
}
/** Pezzi separati di una fetta lungo x (le due gambe sotto il cavallo, uno solo più su). */
const clusters = slices.map((intervals) => {
	intervals.sort((a, b) => a[0] - b[0]);
	const merged = [];
	for (const [xa, xb, za, zb] of intervals) {
		const last = merged.at(-1);
		if (last && xa <= last.x1 + 0.002 * H) {
			last.x1 = Math.max(last.x1, xb);
			last.z0 = Math.min(last.z0, za);
			last.z1 = Math.max(last.z1, zb);
		} else merged.push({ x0: xa, x1: xb, z0: za, z1: zb });
	}
	return merged.filter((c) => c.x1 - c.x0 > 0.01 * H);
});
const sliceAt = (y) => Math.min(SLICES - 1, Math.max(0, Math.floor(((y - y0) / H) * SLICES)));
const extent = (y, key0, key1) => {
	const c = clusters[sliceAt(y)];
	return c.length ? [Math.min(...c.map((p) => p[key0])), Math.max(...c.map((p) => p[key1]))] : [0, 0];
};
const middle = ([a, b]) => (a + b) / 2;

// Cavallo: la quota più bassa da cui la fetta resta un pezzo solo. Sotto, le gambe sono separate.
let crotchSlice = -1;
for (let s = sliceAt(at(0.25)); s < sliceAt(at(0.62)); s++) {
	if ([0, 1, 2, 3].every((k) => clusters[s + k].length === 1)) {
		crotchSlice = s;
		break;
	}
}
const legsApart = crotchSlice > sliceAt(at(0.3));
if (!legsApart) console.warn('⚠ Le gambe non sono separate (gonna, gambe unite?): uso le proporzioni tipiche, la camminata deformerà');
const yCrotch = legsApart ? y0 + (crotchSlice / SLICES) * H : at(0.47);

// Piano tra le due gambe: il centro dello spazio vuoto, mediano sulle fette dove si vedono due pezzi.
const gaps = [];
for (let s = sliceAt(at(0.08)); s < sliceAt(yCrotch); s++) if (clusters[s].length === 2) gaps.push((clusters[s][0].x1 + clusters[s][1].x0) / 2);
gaps.sort((a, b) => a - b);
const xMid = gaps.length ? gaps[gaps.length >> 1] : middle(extent(yCrotch, 'x0', 'x1'));

const yAnkle = at(0.05);
const yHip = Math.min(Math.max(yCrotch + 0.05 * H, at(0.48)), at(0.58));
const yKnee = (yHip + yAnkle) / 2;
const ySpine = yHip + 0.09 * H;
const yChest = yHip + 0.2 * H;
// Collo: la fetta più stretta tra spalle e testa.
let yNeck = at(0.87);
let narrowest = Infinity;
for (let s = sliceAt(at(0.8)); s <= sliceAt(at(0.93)); s++) {
	const [a, b] = extent(y0 + ((s + 0.5) / SLICES) * H, 'x0', 'x1');
	if (b - a < narrowest) [narrowest, yNeck] = [b - a, y0 + ((s + 0.5) / SLICES) * H];
}

/** Centro di una gamba a una quota: la parte della fetta da quel lato del piano tra le gambe. */
function legCenter(side, y) {
	const c = clusters[sliceAt(y)].filter((p) => (middle([p.x0, p.x1]) - xMid) * side > 0 || (p.x0 < xMid && p.x1 > xMid));
	if (!c.length) return [xMid + side * 0.045 * H, y, 0];
	const x = side > 0 ? [Math.max(xMid, Math.min(...c.map((p) => p.x0))), Math.max(...c.map((p) => p.x1))] : [Math.min(...c.map((p) => p.x0)), Math.min(xMid, Math.max(...c.map((p) => p.x1)))];
	return [middle(x), y, middle([Math.min(...c.map((p) => p.z0)), Math.max(...c.map((p) => p.z1))])];
}

// Verso della persona: le punte dei piedi sporgono in avanti rispetto alle caviglie.
if (!facing) {
	const toes = middle(extent(at(0.015), 'z0', 'z1'));
	const ankles = middle(extent(at(0.07), 'z0', 'z1'));
	facing = toes >= ankles ? 1 : -1;
}

// ------------------------------------------------------------ scheletro

// «Sx» e «Dx» sono la sinistra e la destra della persona: guardando verso +z la sua sinistra è +x.
const sides = { Sx: facing, Dx: -facing };
const hipZ = middle([legCenter(1, yCrotch - 0.03 * H)[2], legCenter(-1, yCrotch - 0.03 * H)[2]]);
const chestZ = middle(extent(at(0.8), 'z0', 'z1'));
const bones = [
	{ name: 'Bacino', parent: -1, at: [xMid, yHip, hipZ] },
	{ name: 'Schiena', parent: 0, at: [xMid, ySpine, (hipZ + chestZ) / 2] },
	{ name: 'Petto', parent: 1, at: [xMid, yChest, chestZ] },
	{ name: 'Testa', parent: 2, at: [middle(extent(yNeck, 'x0', 'x1')), yNeck, middle(extent(yNeck, 'z0', 'z1'))] },
];
for (const [suffix, side] of Object.entries(sides)) {
	const hip = legCenter(side, yCrotch - 0.03 * H);
	const first = bones.length;
	bones.push(
		{ name: `Coscia${suffix}`, parent: 0, at: [hip[0], yHip, hip[2]] },
		{ name: `Gamba${suffix}`, parent: first, at: legCenter(side, yKnee) },
		{ name: `Piede${suffix}`, parent: first + 1, at: legCenter(side, yAnkle) },
	);
}
const boneIndex = Object.fromEntries(bones.map((b, i) => [b.name, i]));
const legLength = yHip - yAnkle;

// ------------------------------------------------------------ pesi dei vertici

const ramp = (a, b, v) => {
	const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
	return t * t * (3 - 2 * t);
};

/** Quanto un punto segue ogni osso (somma 1). Dipende quasi solo dalla quota: così mani e braccia seguono il busto senza strappi. */
function weights(x, y, out) {
	out.fill(0);
	// gambe: piene sotto il cavallo; sopra sfumano nel bacino, e verso il centro prima che ai lati
	const lateral = ramp(0, 0.06 * H, Math.abs(x - xMid));
	const centre = ramp(yCrotch - 0.04 * H, yCrotch, y);
	const leg = (1 - ramp(yCrotch - 0.01 * H, yCrotch + 0.08 * H, y)) * (1 - centre + centre * lateral);
	const below = 1 - ramp(yKnee - 0.035 * H, yKnee + 0.035 * H, y);
	const foot = 1 - ramp(yAnkle - 0.015 * H, yAnkle + 0.025 * H, y);
	const suffix = (x - xMid) * facing >= 0 ? 'Sx' : 'Dx';
	out[boneIndex[`Coscia${suffix}`]] = leg * (1 - below);
	out[boneIndex[`Gamba${suffix}`]] = leg * below * (1 - foot);
	out[boneIndex[`Piede${suffix}`]] = leg * below * foot;
	// busto: bacino, schiena, petto e testa uno sopra l'altro
	const head = ramp(yNeck - 0.02 * H, yNeck + 0.02 * H, y);
	const chest = ramp(yChest - 0.05 * H, yChest + 0.05 * H, y);
	const spine = ramp(ySpine - 0.05 * H, ySpine + 0.05 * H, y);
	const body = 1 - leg;
	out[boneIndex.Testa] = body * head;
	out[boneIndex.Petto] = body * (chest - head);
	out[boneIndex.Schiena] = body * (spine - chest);
	out[boneIndex.Bacino] = body * (1 - spine);
}

// ------------------------------------------------------------ animazioni

// Una posa dice, per osso, di quanto si scosta dal riposo: `p` avanti (in radianti: il busto si china, una gamba
// porta indietro il piede), `y` gira verso sinistra, `r` si inclina verso sinistra, `t` sposta di [sinistra, su,
// avanti] in frazioni dell'altezza, `s` scala. Tutto riferito alla persona, non agli assi del file.
const TAU = Math.PI * 2;
const wave = (phase) => Math.sin(TAU * phase);
const pulse = (phase) => 0.5 - 0.5 * Math.cos(TAU * phase);

/** Gambe che tengono i piedi a terra mentre il bacino scende di `drop` e si sposta di `shift` verso sinistra, inclinato di `roll`. */
function plantedLegs(pose, drop, shift, roll) {
	const bend = Math.acos(Math.max(-1, 1 - (drop * H) / legLength));
	const lean = Math.atan2(shift * H, legLength) - roll;
	for (const suffix of ['Sx', 'Dx']) {
		pose[`Coscia${suffix}`] = { p: -bend, r: lean };
		pose[`Gamba${suffix}`] = { p: 2 * bend };
		pose[`Piede${suffix}`] = { p: -bend, r: -lean - roll };
	}
	return pose;
}

const MOVES = {
	cammina: {
		seconds: 1.1,
		pose(t) {
			const pose = {
				Bacino: { y: -0.07 * wave(t), r: 0.03 * wave(t), t: [0, 0.012 * Math.cos(2 * TAU * t) - 0.012, 0] },
				Schiena: { p: 0.03, y: 0.05 * wave(t) },
				Petto: { y: 0.07 * wave(t), r: -0.03 * wave(t) },
				Testa: { y: -0.05 * wave(t) },
			};
			for (const [suffix, offset] of [['Sx', 0], ['Dx', 0.5]]) {
				const phase = t + offset;
				const swing = Math.max(0, Math.cos(TAU * phase)); // la gamba sta venendo avanti
				pose[`Coscia${suffix}`] = { p: -0.42 * wave(phase) };
				pose[`Gamba${suffix}`] = { p: 0.1 + 0.95 * swing ** 1.3 };
				pose[`Piede${suffix}`] = { p: -0.18 * wave(phase) - 0.25 * swing };
			}
			return pose;
		},
	},
	balla: {
		seconds: 2,
		pose(t) {
			const beat = t * 4; // quattro tempi per giro
			const drop = 0.032 * pulse(beat);
			const shift = 0.05 * wave(beat / 2);
			const roll = 0.09 * wave(beat / 2);
			return plantedLegs(
				{
					Bacino: { y: -0.16 * wave(t), r: roll, t: [shift, -drop, 0] },
					Schiena: { r: -0.14 * wave(beat / 2), y: 0.08 * wave(t), p: 0.05 * pulse(beat) },
					Petto: { y: 0.28 * wave(t), r: -0.07 * wave(beat / 2) },
					Testa: { p: 0.1 * pulse(beat), r: 0.08 * wave(beat / 2 + 0.1), y: -0.14 * wave(t) },
				},
				drop,
				shift,
				roll,
			);
		},
	},
	saluta: {
		seconds: 3,
		pose(t) {
			const bow = ramp(0.12, 0.38, t) * (1 - ramp(0.6, 0.86, t)); // giù, fermo, su
			return {
				Bacino: { p: 0.1 * bow, t: [0, 0, -0.03 * bow] },
				Schiena: { p: 0.28 * bow },
				Petto: { p: 0.2 * bow },
				Testa: { p: 0.18 * bow - 0.1 * ramp(0.02, 0.1, t) * (1 - ramp(0.12, 0.3, t)) },
				CosciaSx: { p: -0.1 * bow },
				CosciaDx: { p: -0.1 * bow },
			};
		},
	},
	canta: {
		seconds: 4,
		pose(t) {
			const breath = pulse(t * 2);
			const shift = 0.012 * wave(t);
			const chest = [1 + 0.025 * breath, 1 + 0.01 * breath, 1 + 0.035 * breath];
			return plantedLegs(
				{
					Bacino: { t: [shift, 0, 0] },
					Schiena: { r: 0.04 * wave(t), p: -0.02 * breath },
					Petto: { p: -0.04 - 0.03 * breath, y: 0.06 * wave(t + 0.2), s: chest },
					Testa: { p: -0.12 + 0.06 * wave(t * 4), r: 0.09 * wave(t), y: 0.15 * wave(t + 0.15), s: chest.map((v) => 1 / v) },
				},
				0,
				shift,
				0,
			);
		},
	},
	'canta-e-balla': {
		seconds: 4,
		pose(t) {
			const dance = MOVES.balla.pose((t * 2) % 1);
			const sing = MOVES.canta.pose(t);
			return {
				...dance,
				Petto: { ...dance.Petto, p: sing.Petto.p, s: sing.Petto.s },
				Testa: { ...sing.Testa, p: sing.Testa.p + 0.07 * pulse(t * 8) },
			};
		},
	},
};

/** Rotazione di un osso (quaternione glTF) da avanti, giro e inclinazione riferiti alla persona. */
function quaternion({ p = 0, y = 0, r = 0 }) {
	const [ax, ay, az] = [(facing * p) / 2, y / 2, (-facing * r) / 2];
	const [sx, cx, sy, cy, sz, cz] = [Math.sin(ax), Math.cos(ax), Math.sin(ay), Math.cos(ay), Math.sin(az), Math.cos(az)];
	// giro · avanti · inclinazione
	return [cy * sx * cz + sy * cx * sz, sy * cx * cz - cy * sx * sz, cy * cx * sz - sy * sx * cz, cy * cx * cz + sy * sx * sz];
}

const FPS = 30;

// ------------------------------------------------------------ scrittura

const chunks = [bin];
let length = bin.length;
gltf.bufferViews ??= [];
/** Accoda dati al file binario e ne restituisce l'accessor. */
function append(typed, type, componentType, extra = {}, target) {
	const pad = (4 - (length % 4)) % 4;
	if (pad) chunks.push(Buffer.alloc(pad));
	length += pad;
	const data = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
	gltf.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: data.length, ...(target ? { target } : {}) });
	chunks.push(data);
	length += data.length;
	gltf.accessors.push({ bufferView: gltf.bufferViews.length - 1, componentType, count: typed.length / WIDTH[type], type, ...extra });
	return gltf.accessors.length - 1;
}

// ossa: nodi nuovi, ognuno spostato rispetto al genitore e senza rotazione
const firstBone = gltf.nodes.length;
for (const bone of bones) {
	const parent = bone.parent < 0 ? [0, 0, 0] : bones[bone.parent].at;
	const children = bones.flatMap((b, i) => (bones[b.parent] === bone ? [firstBone + i] : []));
	gltf.nodes.push({ name: bone.name, translation: bone.at.map((v, k) => v - parent[k]), ...(children.length ? { children } : {}) });
}
gltf.scenes[gltf.scene ?? 0].nodes.push(firstBone);

// pesi: quattro ossa per vertice, in byte
const influence = new Float64Array(bones.length);
for (const part of parts) {
	const count = part.position.length / 3;
	const joints = new Uint8Array(count * 4);
	const weight = new Uint8Array(count * 4);
	for (let v = 0; v < count; v++) {
		weights(part.position[v * 3], part.position[v * 3 + 1], influence);
		const top = [...influence.keys()].sort((a, b) => influence[b] - influence[a]).slice(0, 4);
		const total = top.reduce((sum, b) => sum + influence[b], 0);
		let left = 255;
		for (let k = 3; k >= 0; k--) {
			const value = k === 0 ? left : Math.min(left, Math.round((influence[top[k]] / total) * 255));
			left -= value;
			joints[v * 4 + k] = value ? top[k] : 0;
			weight[v * 4 + k] = value;
		}
	}
	part.primitive.attributes.JOINTS_0 = append(joints, 'VEC4', 5121, {}, 34962);
	part.primitive.attributes.WEIGHTS_0 = append(weight, 'VEC4', 5121, { normalized: true }, 34962);
}

// una pelle per nodo con mesh: la matrice del nodo entra in quelle di riposo, perché glTF la ignora sulle mesh con ossa
gltf.skins = [];
const skinOf = new Map();
for (const { node, world } of meshNodes) {
	if (skinOf.has(node)) continue;
	const inverse = new Float32Array(bones.length * 16);
	bones.forEach((bone, i) => {
		const toBone = identity();
		[toBone[12], toBone[13], toBone[14]] = bone.at.map((v) => -v);
		inverse.set(multiply(toBone, world), i * 16);
	});
	gltf.skins.push({ name: 'Persona', joints: bones.map((_, i) => firstBone + i), skeleton: firstBone, inverseBindMatrices: append(inverse, 'MAT4', 5126) });
	skinOf.set(node, gltf.skins.length - 1);
	node.skin = gltf.skins.length - 1;
}

// clip: una chiave ogni 1/30 di secondo, l'ultima uguale alla prima perché il giro si chiuda
gltf.animations ??= [];
for (const key of clipKeys) {
	const move = MOVES[key];
	const frames = Math.round(move.seconds * FPS);
	const times = Float32Array.from({ length: frames + 1 }, (_, i) => (i / frames) * move.seconds);
	const input = append(times, 'SCALAR', 5126, { min: [0], max: [move.seconds] });
	const poses = Array.from(times, (_, i) => move.pose(i === frames ? 0 : i / frames));
	const animation = { name: CLIPS[key], samplers: [], channels: [] };
	const track = (bone, path, width, value) => {
		const values = new Float32Array((frames + 1) * width);
		poses.forEach((pose, i) => values.set(value(pose[bone.name] ?? {}), i * width));
		animation.samplers.push({ input, output: append(values, width === 4 ? 'VEC4' : 'VEC3', 5126), interpolation: 'LINEAR' });
		animation.channels.push({ sampler: animation.samplers.length - 1, target: { node: firstBone + bones.indexOf(bone), path } });
	};
	for (const bone of bones) {
		const used = (field) => poses.some((pose) => pose[bone.name]?.[field]);
		track(bone, 'rotation', 4, quaternion);
		if (used('t')) {
			const rest = gltf.nodes[firstBone + bones.indexOf(bone)].translation;
			track(bone, 'translation', 3, ({ t = [0, 0, 0] }) => [rest[0] + facing * t[0] * H, rest[1] + t[1] * H, rest[2] + facing * t[2] * H]);
		}
		if (used('s')) track(bone, 'scale', 3, ({ s = [1, 1, 1] }) => s);
	}
	gltf.animations.push(animation);
}

gltf.buffers = [{ byteLength: length }];
let json = Buffer.from(JSON.stringify(gltf));
json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const tail = Buffer.alloc((4 - (length % 4)) % 4);
const header = Buffer.alloc(20);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(20 + json.length + 8 + length + tail.length, 8);
header.writeUInt32LE(json.length, 12);
header.writeUInt32LE(0x4e4f534a, 16);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(length + tail.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);
writeFileSync(output, Buffer.concat([header, json, binHeader, ...chunks, tail]));

const cm = (y) => `${Math.round(((y - y0) / H) * 100)}%`;
console.log(`${basename(input)}: alto ${H.toFixed(2)}, ${parts.reduce((n, p) => n + p.position.length / 3, 0).toLocaleString('it-CH')} vertici, guarda verso ${facing > 0 ? '+z' : '-z'}`);
console.log(`Quote sull'altezza: caviglie ${cm(yAnkle)}, ginocchia ${cm(yKnee)}, cavallo ${cm(yCrotch)}, anche ${cm(yHip)}, petto ${cm(yChest)}, collo ${cm(yNeck)}`);
console.log(`Animazioni: ${clipKeys.map((k) => CLIPS[k]).join(', ')}`);
console.log(`Scritto ${output} (${((20 + json.length + 8 + length + tail.length) / 1e6).toFixed(1)} MB)`);
