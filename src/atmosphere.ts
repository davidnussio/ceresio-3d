import {
	CircleGeometry,
	Color,
	FloatType,
	Fog,
	type Material,
	MathUtils,
	Mesh,
	MeshBasicMaterial,
	PCFShadowMap,
	PerspectiveCamera,
	PMREMGenerator,
	Scene,
	ShaderChunk,
	Vector3,
	type WebGLProgramParametersWithUniforms,
	WebGLRenderTarget,
	type WebGLRenderer,
} from 'three';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';

/**
 * Sole: l'ortofoto ha già le sue ombre (volo di tarda mattinata, sole a sud-est), quindi
 * le ombre calcolate cadono dalla stessa parte e non le contraddicono.
 */
const SUN_AZIMUTH = 138; // gradi da nord in senso orario
const SUN_ELEVATION = 47;
const SUN_COLOR = 0xfff0dc;
const SUN_INTENSITY = 3.6;
/**
 * Il cielo di Preetham è molto più luminoso del terreno illuminato dal sole di three.js:
 * lo si riporta in scala, e la luce ambiente che ne deriva ha un suo peso a parte.
 */
const SKY_GAIN = 0.25;
const AMBIENT = 0.19;

/** Fine di ogni cascata di ombre, in metri dalla camera. */
const CASCADES = [70, 280, 1100, 5200];
const SHADOW_MAP = 2048; // px per cascata; sui dispositivi touch la metà
const LIGHT_FAR = 14000;

/** Foschia: densità (1/m) al fondovalle e altezza di scala (m) con cui si dirada salendo. */
const HAZE_DENSITY = 7e-5;
const HAZE_SCALE_HEIGHT = 1100;

export type ShaderPatch = (shader: WebGLProgramParametersWithUniforms) => void;
/** Prepara un materiale illuminato: ombre a cascata più, se serve, una modifica allo shader. */
export type Lit = <M extends Material>(material: M, key?: string, patch?: ShaderPatch) => M;

function makeSky(sun: Vector3) {
	const sky = new Sky();
	const u = sky.material.uniforms;
	u.sunPosition.value.copy(sun);
	u.turbidity.value = 4.5;
	u.rayleigh.value = 1.35;
	u.mieCoefficient.value = 0.0035;
	u.mieDirectionalG.value = 0.82;
	u.cloudCoverage.value = 0.32;
	u.cloudDensity.value = 0.45;
	u.cloudElevation.value = 0.45;
	const output = 'gl_FragColor = vec4( texColor, 1.0 );';
	if (!sky.material.fragmentShader.includes(output)) console.warn('Sky: shader cambiato, luminosità non corretta');
	sky.material.fragmentShader = sky.material.fragmentShader.replace(
		output,
		`gl_FragColor = vec4( texColor * ${SKY_GAIN.toFixed(3)}, 1.0 );`,
	);
	return sky;
}

const glslVec3 = (c: Color) => `vec3( ${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)} )`;

export function createAtmosphere(
	scene: Scene,
	camera: PerspectiveCamera,
	renderer: WebGLRenderer,
	/** baseLevel: quota del fondovalle (lago a Lugano), dove la foschia ha densità HAZE_DENSITY. */
	{ shadowMapSize = SHADOW_MAP, baseLevel = 270 } = {},
) {
	const az = MathUtils.degToRad(SUN_AZIMUTH);
	const el = MathUtils.degToRad(SUN_ELEVATION);
	// x = est, y = alto, z = sud
	const sun = new Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));

	// ---- cielo visibile
	const sky = makeSky(sun);
	sky.scale.setScalar(50000);
	scene.add(sky);

	// ---- cielo senza disco solare né nuvole: luce ambiente e colore della foschia
	const envScene = new Scene();
	const envSky = makeSky(sun);
	envSky.scale.setScalar(50);
	envSky.material.uniforms.showSunDisc.value = 0;
	envSky.material.uniforms.cloudCoverage.value = 0;
	envScene.add(envSky);

	// Colore del cielo all'orizzonte (lineare, non ancora tonemappato): la foschia tende a quello,
	// così le montagne lontane si fondono con il cielo. Verso il sole è più chiaro e caldo.
	const probe = new WebGLRenderTarget(8, 8, { type: FloatType });
	const probeCam = new PerspectiveCamera(8, 1, 0.1, 100);
	const pixels = new Float32Array(8 * 8 * 4);
	// Senza EXT_color_buffer_float (alcuni smartphone) non si può leggere un buffer float:
	// si usa un azzurro misurato su un computer che ce l'ha.
	const fallback = new Color(0.77, 1.17, 1.37);
	const canRead = renderer.extensions.has('EXT_color_buffer_float');
	const sampleSky = (azimuthDeg: number, elevationDeg: number) => {
		if (!canRead) return fallback.clone();
		const a = MathUtils.degToRad(azimuthDeg);
		const e = MathUtils.degToRad(elevationDeg);
		probeCam.lookAt(Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e));
		renderer.setRenderTarget(probe);
		renderer.render(envScene, probeCam);
		renderer.readRenderTargetPixels(probe, 0, 0, 8, 8, pixels);
		renderer.setRenderTarget(null);
		const c = new Color(0, 0, 0);
		for (let i = 0; i < pixels.length; i += 4) {
			c.r += pixels[i] / 64;
			c.g += pixels[i + 1] / 64;
			c.b += pixels[i + 2] / 64;
		}
		return Number.isFinite(c.r + c.g + c.b) && c.r + c.g + c.b > 0 ? c : fallback.clone();
	};
	const haze = sampleSky(SUN_AZIMUTH + 180, 1.5).lerp(sampleSky(SUN_AZIMUTH + 90, 1.5), 0.5);
	const hazeSun = sampleSky(SUN_AZIMUTH, 1.5).lerp(haze, 0.45);
	probe.dispose();

	// La foschia usa i parametri di Fog con un altro significato: near = densità, far = altezza di scala.
	scene.fog = new Fog(haze, HAZE_DENSITY, HAZE_SCALE_HEIGHT);
	scene.background = haze;
	const sunGlsl = `vec3( ${sun.x.toFixed(5)}, ${sun.y.toFixed(5)}, ${sun.z.toFixed(5)} )`;
	ShaderChunk.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
	varying float vFogDepth;
	varying vec3 vFogDir;
#endif`;
	ShaderChunk.fog_vertex = /* glsl */ `
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	vFogDir = mvPosition.xyz * mat3( viewMatrix ); // dalla camera al punto, in coordinate mondo
#endif`;
	ShaderChunk.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
	uniform vec3 fogColor;
	uniform float fogNear;
	uniform float fogFar;
	varying float vFogDepth;
	varying vec3 vFogDir;
#endif`;
	ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
	float fogDist = length( vFogDir );
	vec3 fogRay = vFogDir / max( fogDist, 1e-3 );
	// spessore ottico lungo il raggio in un'atmosfera che si dirada in modo esponenziale con la quota
	float fogK = fogRay.y / fogFar;
	float fogPath = abs( fogK ) > 1e-6 ? ( 1.0 - exp( - fogK * fogDist ) ) / fogK : fogDist;
	float fogT = exp( - fogNear * exp( - ( cameraPosition.y - ${baseLevel.toFixed(1)} ) / fogFar ) * fogPath );
	float fogSun = pow( max( dot( fogRay, ${sunGlsl} ), 0.0 ), 8.0 );
	gl_FragColor.rgb = mix( mix( fogColor, ${glslVec3(hazeSun)}, fogSun ), gl_FragColor.rgb, fogT );
#endif`;

	// ---- luce ambiente dal cielo; sotto l'orizzonte il suolo al sole, che rischiara di luce calda i lati in ombra
	const ground = new Mesh(
		new CircleGeometry(40, 48).rotateX(-Math.PI / 2),
		new MeshBasicMaterial({ color: new Color(0.3, 0.27, 0.22).multiplyScalar(SKY_GAIN / AMBIENT) }),
	);
	ground.position.y = -0.4;
	envScene.add(ground);
	const pmrem = new PMREMGenerator(renderer);
	scene.environment = pmrem.fromScene(envScene, 0.02).texture;
	scene.environmentIntensity = AMBIENT / SKY_GAIN;
	pmrem.dispose();

	// ---- sole con ombre a cascata
	renderer.shadowMap.enabled = true;
	renderer.shadowMap.type = PCFShadowMap;
	const csm = new CSM({
		camera,
		parent: scene,
		cascades: CASCADES.length,
		maxFar: CASCADES[CASCADES.length - 1],
		mode: 'custom',
		customSplitsCallback: (_count: number, _near: number, far: number, breaks: number[]) => {
			for (const d of CASCADES) breaks.push(Math.min(d / far, 1));
		},
		shadowMapSize,
		lightDirection: sun.clone().negate(),
		lightIntensity: SUN_INTENSITY,
		lightNear: 1,
		lightFar: LIGHT_FAR,
		lightMargin: 1800,
	});
	csm.fade = true;
	for (const light of csm.lights) light.color.set(SUN_COLOR);
	// le due cascate lontane si ridisegnano a turno: coprono chilometri e cambiano poco
	csm.lights[2].shadow.autoUpdate = false;
	csm.lights[3].shadow.autoUpdate = false;

	const refresh = () => {
		csm.updateFrustums();
		for (const light of csm.lights) {
			const cam = light.shadow.camera;
			const texel = (cam.right - cam.left) / shadowMapSize;
			light.shadow.normalBias = texel * 1.8;
			light.shadow.bias = (-texel * 0.6) / LIGHT_FAR;
		}
	};
	refresh();

	const lit: Lit = (material, key, patch) => {
		csm.setupMaterial(material);
		const base = material.onBeforeCompile;
		material.onBeforeCompile = (shader, r) => {
			base.call(material, shader, r);
			patch?.(shader);
		};
		// la chiave predefinita è il testo di onBeforeCompile, uguale per tutti: va distinta a mano
		material.customProgramCacheKey = () => `lit:${key ?? ''}`;
		return material;
	};

	let frame = 0;
	return {
		sun,
		sky,
		csm,
		lit,
		/** Da chiamare a ogni frame, dopo aver mosso la camera. */
		update(dt: number) {
			sky.material.uniforms.time.value += dt;
			camera.updateMatrixWorld();
			csm.update();
			frame++;
			csm.lights[2].shadow.needsUpdate = frame < 4 || frame % 2 === 0;
			csm.lights[3].shadow.needsUpdate = frame < 4 || frame % 4 === 1;
		},
		/** Dopo un cambio di dimensioni o di proiezione della camera. */
		resize: refresh,
	};
}

export type Atmosphere = ReturnType<typeof createAtmosphere>;
