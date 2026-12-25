import {
	BufferAttribute,
	BufferGeometry,
	type Camera,
	Color,
	DataTexture,
	Frustum,
	LinearMipmapLinearFilter,
	LinearFilter,
	Matrix4,
	RepeatWrapping,
	RGBAFormat,
	type Scene,
	Vector3,
	type WebGLRenderer,
} from 'three';
import { Water } from 'three/examples/jsm/objects/Water.js';
import type { GeoFrame } from './geo';
import { isLakeBed, LAKE_BED_DEPTH, LAKE_BED_TOP } from './lake';
import { LOD_HIGH, LOD_LOW, LOD_VALUES, TILE_COUNT, TILES } from './terrainLod';

/** Normal map ripetibile: somma di onde con vettori d'onda interi sul toro. */
function makeWaterNormals(): DataTexture {
	const size = 512;
	// Ogni fase ha solo "size" valori distinti, perché kx e ky sono interi.
	// Tabella per onda: ~24 mila coseni invece di 12,6 milioni a 512².
	const waves: { kx: number; ky: number; values: Float64Array }[] = [];
	let seed = 7;
	const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
	for (let i = 0; i < 48; i++) {
		const k = 2 + Math.floor(rnd() * 26);
		const ang = rnd() * Math.PI * 2;
		const kx = Math.round(Math.cos(ang) * k);
		const ky = Math.round(Math.sin(ang) * k);
		if (!kx && !ky) continue;
		const a = 1 / Math.pow(Math.hypot(kx, ky), 1.3);
		const p = rnd() * Math.PI * 2;
		const values = Float64Array.from({ length: size }, (_, j) => Math.cos((j / size) * Math.PI * 2 + p) * a);
		waves.push({ kx, ky, values });
	}
	const data = new Uint8Array(size * size * 4);
	const strength = 2.2;
	for (let y = 0; y < size; y++)
		for (let x = 0; x < size; x++) {
			let dx = 0;
			let dy = 0;
			for (const w of waves) {
				const c = w.values[(w.kx * x + w.ky * y) & (size - 1)]; // size è una potenza di due
				dx += c * w.kx;
				dy += c * w.ky;
			}
			const nx = -dx * strength * 0.05;
			const ny = -dy * strength * 0.05;
			const len = Math.hypot(nx, ny, 1);
			const i = (y * size + x) * 4;
			data[i] = (nx / len) * 127.5 + 127.5;
			data[i + 1] = (ny / len) * 127.5 + 127.5;
			data[i + 2] = (1 / len) * 127.5 + 127.5;
			data[i + 3] = 255;
		}
	const tex = new DataTexture(data, size, size, RGBAFormat);
	tex.wrapS = tex.wrapT = RepeatWrapping;
	tex.generateMipmaps = true;
	tex.minFilter = LinearMipmapLinearFilter;
	tex.magFilter = LinearFilter;
	tex.needsUpdate = true;
	return tex;
}

/**
 * Quali celle della griglia dell'acqua (lato `spacing`, da sud-ovest e per righe) hanno sotto del lago:
 * solo lì serve la superficie. `lod` sono i numeri di `src/terrainLod.ts`: con le quote estreme di un
 * riquadro del terreno quasi mai serve guardarne i nodi.
 */
function lakeCells(frame: GeoFrame, lod: Float32Array, level: number, spacing: number) {
	const { heights } = frame;
	const { area, step, cols } = frame.meta;
	const kmE = (area.e1 - area.e0) / 1000;
	const kmN = (area.n1 - area.n0) / 1000;
	const per = 1000 / TILES / spacing; // celle per lato di un riquadro
	const nodes = spacing / step; // nodi per lato di una cella
	const columns = (area.e1 - area.e0) / spacing;
	const cells = new Uint8Array(columns * ((area.n1 - area.n0) / spacing));
	for (let km = 0; km < kmE * kmN; km++)
		for (let t = 0; t < TILE_COUNT; t++) {
			const low = lod[km * LOD_VALUES + LOD_LOW + t];
			const high = lod[km * LOD_VALUES + LOD_HIGH + t];
			if (low >= level - LAKE_BED_TOP || high < level - LAKE_BED_DEPTH) continue; // tutto riva, o tutto più in basso
			// Tutto fondale, oppure un riquadro di riva o che scende sotto la fascia (l'emissario, un pendio
			// verso un altro lago): lì bisogna guardare cella per cella se un nodo è fondale.
			const whole = low >= level - LAKE_BED_DEPTH && high < level - LAKE_BED_TOP;
			const c0 = ((km % kmE) * TILES + (t % TILES)) * per;
			const r0 = (Math.floor(km / kmE) * TILES + Math.floor(t / TILES)) * per;
			for (let r = r0; r < r0 + per; r++)
				for (let c = c0; c < c0 + per; c++) {
					let lake = whole;
					for (let j = 0; j <= nodes && !lake; j++)
						for (let i = 0; i <= nodes && !lake; i++) lake = isLakeBed(heights[(r * nodes + j) * cols + c * nodes + i], level);
					if (lake) cells[r * columns + c] = 1;
				}
		}
	return cells;
}

/**
 * Superficie del lago con riflessi in tempo reale (Water di three.js).
 * La griglia segue la curvatura terrestre: su 4 km dal centro la superficie
 * scende di oltre un metro rispetto al piano tangente. C'è solo dove sotto c'è del lago: il resto
 * dell'area può stare più in basso dell'acqua (il Piano di Magadino, il Lago Maggiore) e in ogni caso
 * lì lo shader dell'acqua girerebbe per pixel che il terreno poi copre.
 */
export function createLake(
	frame: GeoFrame,
	/** Scarti e quote dei riquadri del terreno (src/terrainLod.ts). */
	lod: Float32Array,
	/** Quota LN02 della superficie dell'acqua (vedi `City.lakeLevel`). */
	level: number,
	sunDirection: Vector3,
	fog: boolean,
	maxAnisotropy = 8,
	/** Avvolge il passaggio di riflessione, per nascondere oggetti costosi solo lì. */
	wrapReflection?: (render: () => void) => void,
	/** Lato in pixel dell'immagine riflessa: le onde la deformano, sui telefoni ne basta metà. */
	reflectionSize = 1024,
	/** Secondi tra un riflesso e il successivo mentre la vista cambia: 0 = a ogni frame; sui telefoni uno sì e uno no. */
	minInterval = 0,
) {
	const { area } = frame.meta;
	const SPACING = 100;
	const cols = (area.e1 - area.e0) / SPACING + 1;
	const rows = (area.n1 - area.n0) / SPACING + 1;

	const center = frame.toLocal(frame.centerE, frame.centerN, level, new Vector3());
	const p = new Vector3();
	const pos = new Float32Array(cols * rows * 3);
	const uv = new Float32Array(cols * rows * 2);
	for (let r = 0; r < rows; r++)
		for (let c = 0; c < cols; c++) {
			frame.toLocal(area.e0 + c * SPACING, area.n0 + r * SPACING, level, p);
			const i = r * cols + c;
			// la mesh è ruotata di -90° su X (come richiede Water): (x, y, z) -> (x, -z, y - y0)
			pos.set([p.x, -p.z, p.y - center.y], i * 3);
			uv.set([c / (cols - 1), r / (rows - 1)], i * 2);
		}
	const lake = lakeCells(frame, lod, level, SPACING);
	const index: number[] = [];
	for (let r = 0; r < rows - 1; r++)
		for (let c = 0; c < cols - 1; c++) {
			if (!lake[r * (cols - 1) + c]) continue;
			const a = r * cols + c;
			const b = a + 1;
			const d = a + cols;
			const e = d + 1;
			index.push(a, b, d, b, e, d);
		}
	const geom = new BufferGeometry();
	geom.setAttribute('position', new BufferAttribute(pos, 3));
	geom.setAttribute('uv', new BufferAttribute(uv, 2));
	geom.setIndex(index);
	geom.computeVertexNormals();

	const water = new Water(geom, {
		textureWidth: reflectionSize,
		textureHeight: reflectionSize,
		waterNormals: makeWaterNormals(),
		sunDirection: sunDirection.clone().normalize(),
		sunColor: new Color(0xfff4e0),
		waterColor: new Color(0.02, 0.075, 0.09), // verde-blu del Ceresio visto dall'alto
		distortionScale: 1.6,
		fog,
	});
	water.name = 'lake';
	water.rotation.x = -Math.PI / 2;
	water.position.y = center.y;
	const u = water.material.uniforms;
	u.size.value = 7.5; // scala delle increspature: onde da mezzo metro a qualche metro, come su un lago
	u.normalSampler.value.anisotropy = maxAnisotropy;

	// Da lontano le increspature fini si ripetono a strisce: le si attenua con la distanza,
	// lasciando un lago quasi a specchio come appare dall'alto.
	const original = 'vec3 surfaceNormal = normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) );';
	if (!water.material.fragmentShader.includes(original)) console.warn('Water: shader cambiato, niente attenuazione');
	water.material.fragmentShader = water.material.fragmentShader.replace(
		original,
		`float camDist = length( eye - worldPosition.xyz );
					float ripple = mix( 1.0, 0.1, smoothstep( 60.0, 1500.0, camDist ) );
					vec3 surfaceNormal = normalize( noise.xzy * vec3( 0.9 * ripple, 1.0, 0.9 * ripple ) );`,
	);

	// Dall'alto il riflesso conta poco e si vede l'acqua profonda: al posto del grigio diffuso
	// dello shader originale, il colore del lago, un po' più chiaro dove le onde guardano il sole.
	const body = 'vec3 albedo = mix( ( sunColor * diffuseLight * 0.3 + scatter ) * getShadowMask(), reflectionSample + specularLight, reflectance );';
	if (!water.material.fragmentShader.includes(body)) console.warn('Water: shader cambiato, colore del lago non corretto');
	water.material.fragmentShader = water.material.fragmentShader.replace(
		body,
		`vec3 deep = waterColor * ( 0.75 + 0.6 * max( dot( surfaceNormal, eyeDirection ), 0.0 ) + 0.5 * diffuseLight );
					vec3 albedo = mix( deep * getShadowMask(), reflectionSample + specularLight, reflectance );`,
	);

	// Il riflesso si disegna prima della scena, non a metà. `Water` lo farebbe nel momento in cui sta per
	// disegnare il lago, interrompendo il passaggio principale: su una scheda grafica che lavora a riquadri
	// (Apple, telefoni) vuol dire salvare e ricaricare per intero il buffer MSAA della scena.
	// A vista ferma le onde continuano a muoversi nello shader: solo l'immagine riflessa (nuvole e dati
	// in arrivo) si riusa per qualche frame.
	let elapsed = Infinity;
	let stale = true; // la vista è cambiata dall'ultimo riflesso
	const renderReflection = water.onBeforeRender.bind(water) as unknown as (renderer: WebGLRenderer, scene: Scene, camera: Camera) => void;
	water.onBeforeRender = () => {};
	const frustum = new Frustum();
	const projection = new Matrix4();

	return {
		mesh: water,
		update(dt: number, changed: boolean) {
			elapsed += dt;
			stale ||= changed;
			u.time.value += dt * 0.6;
		},
		/** Aggiorna l'immagine riflessa, se il lago è nell'inquadratura. Da chiamare prima di disegnare la scena. */
		reflect(renderer: WebGLRenderer, scene: Scene, camera: Camera) {
			if (!water.visible || elapsed < (stale ? minInterval : 1 / 12)) return;
			water.updateWorldMatrix(true, false);
			frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
			if (!frustum.intersectsObject(water)) return;
			elapsed = 0;
			stale = false;
			const render = () => renderReflection(renderer, scene, camera);
			if (wrapReflection) wrapReflection(render);
			else render();
		},
	};
}
