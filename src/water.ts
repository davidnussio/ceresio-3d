import {
	BufferAttribute,
	BufferGeometry,
	Color,
	DataTexture,
	LinearMipmapLinearFilter,
	LinearFilter,
	RepeatWrapping,
	RGBAFormat,
	Vector3,
} from 'three';
import { Water } from 'three/examples/jsm/objects/Water.js';
import type { GeoFrame } from './geo';

/**
 * Quota della superficie dell'acqua (LN02). In swissALTI3D il Ceresio è piatto a
 * 270.5 m e le rive partono da circa 271.2 m: l'acqua sta in mezzo, così copre il lago
 * e il terreno più alto la nasconde da solo, senza bisogno di una maschera.
 */
export const LAKE_LEVEL = 270.75;

/** Normal map ripetibile: somma di onde con vettori d'onda interi sul toro. */
function makeWaterNormals(size = 512): DataTexture {
	const waves: { kx: number; ky: number; a: number; p: number }[] = [];
	let seed = 7;
	const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
	for (let i = 0; i < 48; i++) {
		const k = 2 + Math.floor(rnd() * 26);
		const ang = rnd() * Math.PI * 2;
		const kx = Math.round(Math.cos(ang) * k);
		const ky = Math.round(Math.sin(ang) * k);
		if (!kx && !ky) continue;
		waves.push({ kx, ky, a: 1 / Math.pow(Math.hypot(kx, ky), 1.3), p: rnd() * Math.PI * 2 });
	}
	const data = new Uint8Array(size * size * 4);
	const strength = 2.2;
	for (let y = 0; y < size; y++)
		for (let x = 0; x < size; x++) {
			let dx = 0;
			let dy = 0;
			for (const w of waves) {
				const c = Math.cos(((w.kx * x + w.ky * y) / size) * Math.PI * 2 + w.p) * w.a;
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
 * Superficie del lago con riflessi in tempo reale (Water di three.js).
 * La griglia segue la curvatura terrestre: su 4 km dal centro la superficie
 * scende di oltre un metro rispetto al piano tangente.
 */
export function createLake(
	frame: GeoFrame,
	sunDirection: Vector3,
	fog: boolean,
	maxAnisotropy = 8,
	/** Avvolge il passaggio di riflessione, per nascondere oggetti costosi solo lì. */
	wrapReflection?: (render: () => void) => void,
) {
	const { area } = frame.meta;
	const SPACING = 100;
	const cols = (area.e1 - area.e0) / SPACING + 1;
	const rows = (area.n1 - area.n0) / SPACING + 1;

	const center = frame.toLocal(frame.centerE, frame.centerN, LAKE_LEVEL, new Vector3());
	const p = new Vector3();
	const pos = new Float32Array(cols * rows * 3);
	const uv = new Float32Array(cols * rows * 2);
	for (let r = 0; r < rows; r++)
		for (let c = 0; c < cols; c++) {
			frame.toLocal(area.e0 + c * SPACING, area.n0 + r * SPACING, LAKE_LEVEL, p);
			const i = r * cols + c;
			// la mesh è ruotata di -90° su X (come richiede Water): (x, y, z) -> (x, -z, y - y0)
			pos.set([p.x, -p.z, p.y - center.y], i * 3);
			uv.set([c / (cols - 1), r / (rows - 1)], i * 2);
		}
	const index: number[] = [];
	for (let r = 0; r < rows - 1; r++)
		for (let c = 0; c < cols - 1; c++) {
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
		textureWidth: 1024,
		textureHeight: 1024,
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

	if (wrapReflection) {
		const renderReflection = water.onBeforeRender.bind(water);
		water.onBeforeRender = (...args) => wrapReflection(() => renderReflection(...args));
	}

	return {
		mesh: water,
		update(dt: number) {
			u.time.value += dt * 0.6;
		},
	};
}
