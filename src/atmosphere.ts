import {
	CircleGeometry,
	Color,
	Fog,
	type IUniform,
	type Material,
	MathUtils,
	Matrix4,
	Mesh,
	MeshBasicMaterial,
	PCFShadowMap,
	PerspectiveCamera,
	PMREMGenerator,
	Scene,
	ShaderChunk,
	Vector3,
	type WebGLProgramParametersWithUniforms,
	type WebGLRenderTarget,
	type WebGLRenderer,
} from 'three';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { createRain } from './rain';

/** Lugano e Bellinzona stanno a un quarto di grado l'una dall'altra: per il percorso del sole basta un punto. */
const LATITUDE = 46.0;
const LONGITUDE = 8.96;

/**
 * Sole di riferimento: l'ortofoto ha già le sue ombre (volo di tarda mattinata, sole a sud-est, a 138°
 * da nord e 47° sull'orizzonte), quindi con l'ora predefinita le ombre calcolate cadono dalla stessa
 * parte e non le contraddicono. A quell'altezza valgono colore e intensità qui sotto.
 */
const SUN_REFERENCE_ELEVATION = 47;
const SUN_COLOR = 0xfff0dc;
const SUN_INTENSITY = 3.6;
/** Spessore ottico dell'aria allo zenit per rosso, verde e blu: verso l'orizzonte il sole si arrossa. */
const EXTINCTION = [0.065, 0.125, 0.26];

/** Di notte la luce viene dalla luna, ferma a sud-sud-ovest. */
const MOON_AZIMUTH = 200;
const MOON_ELEVATION = 40;
const MOON_COLOR = new Color(0.55, 0.7, 1);
const MOON_INTENSITY = 0.5;

/**
 * Il cielo di Preetham è molto più luminoso del terreno illuminato dal sole di three.js:
 * lo si riporta in scala, e la luce ambiente che ne deriva ha un suo peso a parte.
 */
const SKY_GAIN = 0.25;
const AMBIENT = 0.19;
/**
 * Cielo coperto, al crepuscolo e di notte, prima di SKY_GAIN. Lo shader di Sky si spegne già con il sole
 * all'orizzonte: senza un fondo suo il crepuscolo sarebbe più buio della notte.
 */
const OVERCAST_SKY = new Color(3.3, 3.5, 3.7);
const TWILIGHT_SKY = new Color(0.16, 0.2, 0.34);
const NIGHT_SKY = new Color(0.035, 0.055, 0.12);

/** Di quanto al massimo si alza l'esposizione al buio. */
const MAX_ADAPT = 2.7;

/** Fine di ogni cascata di ombre, in metri dalla camera. */
const CASCADES = [70, 280, 1100, 5200];
/**
 * Mentre la vista cambia, ogni quanti frame si ridisegna ogni cascata e in quale frame del giro: le lontane
 * a turno. Su smartphone e tablet (`slowShadows`) a turno anche la seconda, e tutte più di rado.
 */
const CADENCE = [[1, 0], [1, 0], [2, 0], [4, 1]];
const CADENCE_SLOW = [[1, 0], [2, 0], [4, 1], [8, 3]];
const SHADOW_MAP = 2048; // px per cascata; sui dispositivi touch la metà
const LIGHT_FAR = 14000;

/** Foschia di riferimento: densità (1/m) al fondovalle. L'altezza con cui si dirada dipende dal meteo. */
const HAZE_DENSITY = 7e-5;
/** La luce ambiente si ricalcola al massimo ogni tanti millisecondi mentre si trascina un cursore. */
const ENV_INTERVAL = 120;

interface Weather {
	label: string;
	/** Copertura delle nuvole e foschia proposte: i cursori del pannello partono da qui. */
	clouds: number;
	haze: number;
	cloudDensity: number;
	turbidity: number;
	/** Quanta luce diretta del sole arriva a terra. */
	sun: number;
	/** Quanto il cielo è una coltre grigia uniforme. */
	overcast: number;
	/** Altezza di scala della foschia (m): bassa = nebbia che resta nel fondovalle. */
	hazeHeight: number;
	rain: number;
}

export const WEATHER = {
	sereno: { label: '☀️ Sereno', clouds: 0.06, haze: 0.6, cloudDensity: 0.4, turbidity: 3, sun: 1, overcast: 0, hazeHeight: 1100, rain: 0 },
	variabile: { label: '⛅ Variabile', clouds: 0.32, haze: 1, cloudDensity: 0.45, turbidity: 4.5, sun: 1, overcast: 0, hazeHeight: 1100, rain: 0 },
	coperto: { label: '☁️ Coperto', clouds: 0.95, haze: 1.6, cloudDensity: 0.9, turbidity: 8, sun: 0.1, overcast: 0.85, hazeHeight: 1400, rain: 0 },
	pioggia: { label: '🌧 Pioggia', clouds: 1, haze: 5, cloudDensity: 1, turbidity: 10, sun: 0.03, overcast: 1, hazeHeight: 1600, rain: 1 },
	nebbia: { label: '🌫 Nebbia', clouds: 0.4, haze: 150, cloudDensity: 0.5, turbidity: 8, sun: 0.55, overcast: 0.6, hazeHeight: 160, rain: 0 },
} satisfies Record<string, Weather>;
export type WeatherId = keyof typeof WEATHER;

export interface AtmosphereSettings {
	/** Ora locale, in minuti da mezzanotte. */
	minutes: number;
	/** Mese, da 1 a 12: decide quanto sale il sole e l'ora legale. */
	month: number;
	weather: WeatherId;
	/** Foschia, come multiplo di quella di riferimento (visibilità al fondovalle: 56 km diviso questo numero). */
	haze: number;
	/** Copertura delle nuvole, da 0 a 1. */
	clouds: number;
}

/** Metà aprile alle 11:35: il sole dell'ortofoto. */
export const DEFAULT_SETTINGS: Readonly<AtmosphereSettings> = {
	minutes: 11 * 60 + 35,
	month: 4,
	weather: 'variabile',
	haze: WEATHER.variabile.haze,
	clouds: WEATHER.variabile.clouds,
};
export const HAZE_RANGE = [0.125, 400] as const;
/** Visibilità al fondovalle in metri (contrasto ridotto al 2 %) per una data foschia. */
export const visibility = (haze: number) => 3.912 / (HAZE_DENSITY * haze);

/**
 * Il ciclo sulle cascate di CSM legge ogni mappa d'ombra con `getShadow( directionalShadowMap[ i ], ... )`. Sul PowerVR
 * del Pixel 10 uno shader grande perde la mappa nel passaggio alla funzione dalla terza cascata in poi: ogni lettura
 * risponde «in ombra» e il terreno lontano resta senza sole, mentre tetti e alberi lo ricevono. Nessun errore: il
 * programma è collegato, uniform e unità di texture sono giusti. Leggere la mappa sul posto, con gli stessi cinque
 * campioni, è ciò che il driver esegue bene (visto in futuraliv sul telefono, 2026-12-20).
 *
 * Le cascate sono un solo sole: le ombre si mescolano dove due cascate si incontrano e la luce si somma una volta
 * sola, invece di una per cascata come fa CSM; il risultato è lo stesso.
 */
const CSM_FADE = '#if defined( USE_SHADOWMAP ) && defined( CSM_FADE )';
const CASCADES_IN_PLACE = /* glsl */ `#if defined( USE_SHADOWMAP ) && defined( CSM_FADE ) && defined( SHADOWMAP_TYPE_PCF ) && NUM_DIR_LIGHT_SHADOWS > 0
		getDirectionalLightInfo( directionalLights[ 0 ], directLight );
		float csmShadow = 1.0;
		// una superficie che non guarda il sole non riceve luce diretta: lì l'ombra non si legge
		if ( receiveShadow && dot( geometryNormal, directLight.direction ) > 0.0 ) {
			csmShadow = 0.0;
			float csmPhi = interleavedGradientNoise( gl_FragCoord.xy ) * PI2;
			vec2 csmCascade;
			float csmCenter;
			float csmMargin;
			float csmNear;
			float csmFar;
			#pragma unroll_loop_start
			for ( int i = 0; i < NUM_DIR_LIGHT_SHADOWS; i ++ ) {
				// la profondità cresce allontanandosi dalla camera: x è l'inizio della cascata, y la fine
				csmCascade = CSM_cascades[ i ];
				csmCenter = ( csmCascade.x + csmCascade.y ) / 2.0;
				csmMargin = linearDepth < csmCenter ? csmCascade.x : csmCascade.y;
				csmMargin = 0.25 * csmMargin * csmMargin;
				csmNear = csmCascade.x - csmMargin / 2.0;
				csmFar = csmCascade.y + csmMargin / 2.0;
				if ( linearDepth >= csmNear && ( linearDepth < csmFar || UNROLLED_LOOP_INDEX == CSM_CASCADES - 1 ) ) {
					float csmWeight = csmMargin > 0.0 ? clamp( min( linearDepth - csmNear, csmFar - linearDepth ) / csmMargin, 0.0, 1.0 ) : 1.0;
					directionalLightShadow = directionalLightShadows[ i ];
					vec3 csmCoord = vDirectionalShadowCoord[ i ].xyz / vDirectionalShadowCoord[ i ].w;
					#ifdef USE_REVERSED_DEPTH_BUFFER
						csmCoord.z -= directionalLightShadow.shadowBias;
					#else
						csmCoord.z += directionalLightShadow.shadowBias;
					#endif
					float csmLit = 1.0;
					if ( csmCoord.x >= 0.0 && csmCoord.x <= 1.0 && csmCoord.y >= 0.0 && csmCoord.y <= 1.0 && csmCoord.z <= 1.0 ) {
						// i campioni di getShadow() di three: mai passare il sampler a una funzione
						vec2 csmRadius = directionalLightShadow.shadowRadius / directionalLightShadow.shadowMapSize;
						csmLit = 0.2 * (
							texture( directionalShadowMap[ i ], vec3( csmCoord.xy + vogelDiskSample( 0, 5, csmPhi ) * csmRadius, csmCoord.z ) ) +
							texture( directionalShadowMap[ i ], vec3( csmCoord.xy + vogelDiskSample( 1, 5, csmPhi ) * csmRadius, csmCoord.z ) ) +
							texture( directionalShadowMap[ i ], vec3( csmCoord.xy + vogelDiskSample( 2, 5, csmPhi ) * csmRadius, csmCoord.z ) ) +
							texture( directionalShadowMap[ i ], vec3( csmCoord.xy + vogelDiskSample( 3, 5, csmPhi ) * csmRadius, csmCoord.z ) ) +
							texture( directionalShadowMap[ i ], vec3( csmCoord.xy + vogelDiskSample( 4, 5, csmPhi ) * csmRadius, csmCoord.z ) ) );
						csmLit = mix( 1.0, csmLit, directionalLightShadow.shadowIntensity );
					}
					#if ( UNROLLED_LOOP_INDEX == CSM_CASCADES - 1 )
						// oltre la metà dell'ultima cascata le ombre sfumano
						if ( linearDepth > csmCenter ) {
							csmLit = mix( 1.0, csmLit, csmWeight );
							csmWeight = 1.0;
						}
					#endif
					csmShadow += csmWeight * csmLit;
				}
			}
			#pragma unroll_loop_end
		}
		directLight.color *= csmShadow;
		#ifdef LOCAL_SUN
			// ombre calcolate dal materiale stesso, per esempio quella di un davanzale (src/buildingLod.ts)
			directLight.color *= localSun;
		#endif
		RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	#elif defined( USE_SHADOWMAP ) && defined( CSM_FADE )`;

/** Mette le cascate lette sul posto davanti al ciclo di CSM, che resta per gli altri tipi di mappa d'ombra. */
function cascadesInPlace(chunk: string) {
	if (!chunk.includes(CSM_FADE)) {
		console.warn('CSM: shader cambiato, ombre lontane non corrette su alcuni telefoni');
		return chunk;
	}
	return chunk.replace(CSM_FADE, () => CASCADES_IN_PLACE);
}

export type ShaderPatch = (shader: WebGLProgramParametersWithUniforms) => void;
/** Prepara un materiale illuminato: ombre a cascata più, se serve, una modifica allo shader. */
export type Lit = <M extends Material>(material: M, key?: string, patch?: ShaderPatch) => M;

/** Direzione da azimut (gradi da nord in senso orario) ed elevazione: x = est, y = alto, z = sud. */
function direction(azimuthDeg: number, elevationDeg: number, out = new Vector3()) {
	const a = MathUtils.degToRad(azimuthDeg);
	const e = MathUtils.degToRad(elevationDeg);
	return out.set(Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e));
}

/** Direzione del sole a una certa ora locale di metà mese. Restituisce l'elevazione in gradi. */
function sunDirection(minutes: number, month: number, out: Vector3) {
	const day = (month - 0.5) * 30.44;
	const decl = MathUtils.degToRad(23.44) * Math.sin((2 * Math.PI * (284 + day)) / 365);
	const utcOffset = month >= 4 && month <= 10 ? 2 : 1; // ora legale da aprile a ottobre
	const solarHour = minutes / 60 - utcOffset + LONGITUDE / 15;
	const h = MathUtils.degToRad(15 * (solarHour - 12));
	const lat = MathUtils.degToRad(LATITUDE);
	const up = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(h);
	const north = Math.cos(lat) * Math.sin(decl) - Math.sin(lat) * Math.cos(decl) * Math.cos(h);
	out.set(-Math.cos(decl) * Math.sin(h), up, -north);
	return MathUtils.radToDeg(Math.asin(MathUtils.clamp(up, -1, 1)));
}

/** Quanta aria attraversa la luce del sole rispetto allo zenit (Kasten e Young). */
function airMass(elevationDeg: number) {
	const e = Math.max(elevationDeg, 0);
	return 1 / (Math.sin(MathUtils.degToRad(e)) + 0.15 * (e + 3.885) ** -1.253);
}

// Costanti dello shader di Sky, per rifarne i conti qui sotto
const SUN_CUTOFF = 1.6110731556870734;
const TOTAL_RAYLEIGH = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5];
const MIE_CONST = [1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14];
const SKY_FLOOR = [0, 0.0003, 0.00075];

/**
 * Luminosità del cielo rispetto a quella con il sole di riferimento: lo shader di Sky spegne il cielo
 * man mano che il sole scende e lo azzera poco sotto l'orizzonte.
 */
function daylight(sun: Vector3) {
	const zenith = Math.acos(MathUtils.clamp(sun.y, -1, 1));
	return Math.max(0, 1 - Math.exp(-(SUN_CUTOFF - zenith) / 1.5)) / 0.437;
}

/**
 * Colore del cielo in una direzione, senza nuvole né disco solare (lineare, già in scala): gli stessi conti
 * dello shader di makeSky, rifatti in JavaScript. Leggerlo dalla scheda grafica costerebbe una pausa a ogni
 * modifica, e su alcuni smartphone un buffer a virgola mobile non si può leggere affatto.
 */
function skyColor(dir: Vector3, sun: Vector3, u: Sky['material']['uniforms'], out: Color) {
	const sunE = 437 * daylight(sun);
	const zenith = Math.acos(Math.max(0, dir.y));
	const path = 1 / (Math.cos(zenith) + 0.15 * (93.885 - MathUtils.radToDeg(zenith)) ** -1.253);
	const cosTheta = dir.dot(sun);
	const g: number = u.mieDirectionalG.value;
	const rayleighPhase = (3 / (16 * Math.PI)) * (1 + (cosTheta * 0.5 + 0.5) ** 2);
	const miePhase = ((1 / (4 * Math.PI)) * (1 - g * g)) / (1 - 2 * g * cosTheta + g * g) ** 1.5;
	const lowSun = MathUtils.clamp((1 - sun.y) ** 5, 0, 1);
	const overcast = (sunE / 437) * (0.62 + 0.38 * Math.max(dir.y, 0));
	const grey = OVERCAST_SKY.toArray();
	const night = (u.uNight.value as Color).toArray();
	const rgb = [0, 1, 2].map((i) => {
		const betaR = TOTAL_RAYLEIGH[i] * u.rayleigh.value;
		const betaM = 0.434 * (0.2 * u.turbidity.value * 1e-17) * MIE_CONST[i] * u.mieCoefficient.value;
		const extinction = Math.exp(-(betaR * 8.4e3 + betaM * 1.25e3) * path);
		const scatter = sunE * ((betaR * rayleighPhase + betaM * miePhase) / (betaR + betaM));
		const inScatter = (scatter * (1 - extinction)) ** 1.5 * MathUtils.lerp(1, Math.sqrt(scatter * extinction), lowSun);
		const clear = (inScatter + 0.1 * extinction) * 0.04 + SKY_FLOOR[i];
		return (MathUtils.lerp(clear, grey[i] * overcast, u.uOvercast.value) + night[i]) * SKY_GAIN;
	});
	return out.setRGB(rgb[0], rgb[1], rgb[2]);
}
/** Altezze sull'orizzonte (gradi) su cui si fa la media per il colore della foschia. */
const HORIZON = [-2, 0, 1.5, 3, 5];

function makeSky() {
	const sky = new Sky();
	const u = sky.material.uniforms;
	u.rayleigh.value = 1.35;
	u.mieCoefficient.value = 0.0035;
	u.mieDirectionalG.value = 0.82;
	u.cloudElevation.value = 0.45;
	u.uOvercast = { value: 0 };
	u.uOvercastColor = { value: OVERCAST_SKY };
	u.uNight = { value: new Color(0, 0, 0) };
	// In più rispetto allo shader originale: coltre grigia (più chiara allo zenit, come un vero cielo coperto),
	// un fondo blu per la notte e la luminosità riportata in scala.
	const output = 'gl_FragColor = vec4( texColor, 1.0 );';
	if (!sky.material.fragmentShader.includes(output)) console.warn('Sky: shader cambiato, luminosità non corretta');
	sky.material.fragmentShader =
		'uniform float uOvercast;\nuniform vec3 uOvercastColor;\nuniform vec3 uNight;\n' +
		sky.material.fragmentShader.replace(
			output,
			`vec3 overcast = uOvercastColor * ( vSunE / 437.0 ) * ( 0.62 + 0.38 * max( direction.y, 0.0 ) );
			texColor = mix( texColor, overcast, uOvercast ) + uNight;
			gl_FragColor = vec4( texColor * ${SKY_GAIN.toFixed(3)}, 1.0 );`,
		);
	return sky;
}

export function createAtmosphere(
	scene: Scene,
	camera: PerspectiveCamera,
	renderer: WebGLRenderer,
	/** baseLevel: quota del fondovalle (lago a Lugano), dove la foschia ha la densità piena. */
	{ shadowMapSize = SHADOW_MAP, baseLevel = 270, slowShadows = false } = {},
) {
	const cadence = slowShadows ? CADENCE_SLOW : CADENCE;
	const settings: AtmosphereSettings = { ...DEFAULT_SETTINGS };
	const exposure = renderer.toneMappingExposure;

	/** Da dove viene la luce: il sole di giorno, la luna di notte. */
	const sun = new Vector3();
	/** Il sole vero, anche sotto l'orizzonte: lo usano il cielo e il chiarore della foschia. */
	const trueSun = new Vector3();
	const moon = direction(MOON_AZIMUTH, MOON_ELEVATION);
	/** Colore e intensità della luce rispetto al sole di riferimento (1, 1, 1 con le impostazioni predefinite). */
	const lightRatio = new Color(1, 1, 1);

	// ---- cielo visibile
	const sky = makeSky();
	sky.scale.setScalar(50000);
	// per ultimo: lo shader del cielo, con le nuvole, si esegue solo sui pixel che nient'altro ha coperto
	sky.renderOrder = 10;
	scene.add(sky);

	// ---- cielo senza disco solare né nuvole: luce ambiente e colore della foschia
	const envScene = new Scene();
	const envSky = makeSky();
	envSky.scale.setScalar(50);
	envSky.material.uniforms.showSunDisc.value = 0;
	envSky.material.uniforms.cloudCoverage.value = 0;
	envScene.add(envSky);
	// sotto l'orizzonte il suolo al sole, che rischiara di luce calda i lati in ombra
	const groundColor = new Color(0.3, 0.27, 0.22).multiplyScalar(SKY_GAIN / AMBIENT);
	const ground = new Mesh(new CircleGeometry(40, 48).rotateX(-Math.PI / 2), new MeshBasicMaterial());
	ground.position.y = -0.4;
	envScene.add(ground);

	// Colore del cielo all'orizzonte (lineare, non ancora tonemappato): la foschia tende a quello,
	// così le montagne lontane si fondono con il cielo. Verso il sole è più chiaro e caldo.
	const sample = new Color();
	const ray = new Vector3();
	const horizon = (azimuthDeg: number, out: Color) => {
		out.setRGB(0, 0, 0);
		for (const elevation of HORIZON) out.add(skyColor(direction(azimuthDeg, elevation, ray), trueSun, envSky.material.uniforms, sample));
		return out.multiplyScalar(1 / HORIZON.length);
	};

	// La foschia usa i parametri di Fog con un altro significato: near = densità, far = altezza di scala.
	// Direzione del sole e chiarore verso il sole cambiano con l'ora: sono uniform condivisi da tutti i
	// materiali passati da lit() e dal lago; un materiale che non li ha resta senza chiarore, niente di più.
	const haze = new Color();
	const fog = new Fog(haze, HAZE_DENSITY, WEATHER[settings.weather].hazeHeight);
	scene.fog = fog;
	scene.background = haze;
	const fogUniforms = {
		fogSunDir: { value: trueSun },
		fogSunGlow: { value: new Color(0, 0, 0) },
	};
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
	uniform vec3 fogSunDir;
	uniform vec3 fogSunGlow;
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
	float fogSun = pow( max( dot( fogRay, fogSunDir ), 0.0 ), 8.0 );
	gl_FragColor.rgb = mix( fogColor + fogSunGlow * fogSun, gl_FragColor.rgb, fogT );
#endif`;

	// ---- luce ambiente dal cielo
	const pmrem = new PMREMGenerator(renderer);
	let envTarget: WebGLRenderTarget | undefined;
	scene.environmentIntensity = AMBIENT / SKY_GAIN;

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
		lightDirection: new Vector3(0, -1, 0),
		lightIntensity: SUN_INTENSITY,
		lightNear: 1,
		lightFar: LIGHT_FAR,
		lightMargin: 1800,
	});
	csm.fade = true;
	// CSM ha appena messo il suo chunk
	ShaderChunk.lights_fragment_begin = cascadesInPlace(ShaderChunk.lights_fragment_begin);
	for (const light of csm.lights) light.shadow.autoUpdate = false;
	const lastView = new Matrix4();
	let dirty = true;
	let reset = true;
	const invalidate = () => { dirty = true; };

	const refresh = () => {
		reset = true;
		csm.updateFrustums();
		for (const light of csm.lights) {
			const cam = light.shadow.camera;
			cam.layers.enable(1); // alberi semplificati per le ombre e oggetti dietro i rilievi
			const texel = (cam.right - cam.left) / shadowMapSize;
			light.shadow.normalBias = texel * 1.8;
			light.shadow.bias = (-texel * 0.6) / LIGHT_FAR;
		}
	};
	refresh();

	const lit: Lit = (material, key, patch) => {
		csm.setupMaterial(material);
		material.addEventListener('dispose', () => csm.shaders.delete(material));
		const base = material.onBeforeCompile;
		material.onBeforeCompile = (shader, r) => {
			base.call(material, shader, r);
			Object.assign(shader.uniforms, fogUniforms);
			patch?.(shader);
		};
		// la chiave predefinita è il testo di onBeforeCompile, uguale per tutti: va distinta a mano
		material.customProgramCacheKey = () => `lit:${key ?? ''}`;
		return material;
	};

	// ---- pioggia
	const rain = createRain();
	scene.add(rain.object);

	// ---- lago: il riflesso del sole segue direzione e colore della luce
	const waters: { color: Color; base: Color }[] = [];

	const sunColor = new Color(SUN_COLOR);
	const lightColor = new Color();
	const towardsSun = new Color();
	let envDirty = true;
	let envTime = -Infinity;

	/** Subito a ogni modifica: direzione e colore della luce, cielo, foschia. La luce ambiente segue con `refreshEnv`. */
	const apply = () => {
		reset = true;
		const weather: Weather = WEATHER[settings.weather];
		const elevation = sunDirection(settings.minutes, settings.month, trueSun);
		// tra il tramonto e la luna c'è un intervallo senza luce diretta: lì le ombre cambiano lato senza che si veda
		const day = MathUtils.smoothstep(elevation, -1, 3);
		const night = 1 - MathUtils.smoothstep(elevation, -9, -4);
		let intensity: number;
		if (day > 0) {
			sun.copy(trueSun);
			const extra = airMass(elevation) - airMass(SUN_REFERENCE_ELEVATION);
			lightColor.setRGB(
				sunColor.r * Math.exp(-EXTINCTION[0] * extra),
				sunColor.g * Math.exp(-EXTINCTION[1] * extra),
				sunColor.b * Math.exp(-EXTINCTION[2] * extra),
			);
			intensity = SUN_INTENSITY * day * weather.sun;
		} else {
			sun.copy(moon);
			lightColor.copy(MOON_COLOR);
			intensity = MOON_INTENSITY * night * Math.sqrt(weather.sun);
		}
		csm.lightDirection.copy(sun).negate();
		for (const light of csm.lights) {
			light.color.copy(lightColor);
			light.intensity = intensity;
		}
		lightRatio.setRGB(lightColor.r / sunColor.r, lightColor.g / sunColor.g, lightColor.b / sunColor.b).multiplyScalar(intensity / SUN_INTENSITY);
		for (const w of waters) w.color.copy(w.base).multiply(lightRatio);
		ground.material.color.copy(groundColor).multiply(lightRatio);

		for (const s of [sky, envSky]) {
			const u = s.material.uniforms;
			u.sunPosition.value.copy(trueSun);
			u.turbidity.value = weather.turbidity;
			u.cloudDensity.value = weather.cloudDensity;
			u.uOvercast.value = weather.overcast;
			(u.uNight.value as Color)
				.copy(NIGHT_SKY)
				.lerp(TWILIGHT_SKY, MathUtils.smoothstep(elevation, -10, -2))
				.multiplyScalar(1 - MathUtils.smoothstep(elevation, 0, 8));
		}
		sky.material.uniforms.cloudCoverage.value = settings.clouds;

		const azimuth = MathUtils.radToDeg(Math.atan2(trueSun.x, -trueSun.z));
		horizon(azimuth + 180, haze).lerp(horizon(azimuth + 90, towardsSun), 0.5);
		horizon(azimuth, towardsSun).lerp(haze, 0.45);
		fog.color.copy(haze);
		fog.near = HAZE_DENSITY * settings.haze;
		fog.far = weather.hazeHeight;
		fogUniforms.fogSunGlow.value.setRGB(towardsSun.r - haze.r, towardsSun.g - haze.g, towardsSun.b - haze.b);
		rain.color.copy(haze).multiplyScalar(1.5);
		rain.setIntensity(weather.rain);

		// l'occhio si abitua: con il sole basso e di notte, e un po' sotto un cielo coperto, si apre il diaframma
		const adapt = MathUtils.clamp(daylight(trueSun) ** -0.45, 0.9, MAX_ADAPT);
		renderer.toneMappingExposure = exposure * Math.min(adapt * (1 + 0.3 * weather.overcast), MAX_ADAPT);
		envDirty = true;
	};

	/** Luce ambiente dal cielo: la parte costosa, al massimo ogni ENV_INTERVAL mentre si trascina un cursore. */
	const refreshEnv = () => {
		envDirty = false;
		envTime = performance.now();
		const target = pmrem.fromScene(envScene, 0.02);
		scene.environment = target.texture;
		envTarget?.dispose();
		envTarget = target;
	};

	const set = (patch: Partial<AtmosphereSettings>) => {
		const s = { ...settings, ...patch };
		settings.minutes = Number.isFinite(s.minutes) ? MathUtils.euclideanModulo(s.minutes, 1440) : settings.minutes;
		settings.month = Number.isFinite(s.month) ? MathUtils.clamp(Math.round(s.month), 1, 12) : settings.month;
		settings.weather = Object.hasOwn(WEATHER, s.weather) ? s.weather : settings.weather;
		settings.haze = Number.isFinite(s.haze) ? MathUtils.clamp(s.haze, HAZE_RANGE[0], HAZE_RANGE[1]) : settings.haze;
		settings.clouds = Number.isFinite(s.clouds) ? MathUtils.clamp(s.clouds, 0, 1) : settings.clouds;
		apply();
	};
	apply();
	refreshEnv();

	let frame = 0;
	const pending = csm.lights.map(() => false);
	const hadCaster = csm.lights.map(() => false);
	return {
		/** Direzione della luce (sole o luna): cambia sul posto. */
		sun,
		sky,
		csm,
		lit,
		/** Impostazioni correnti: si cambiano con `set`. */
		settings: settings as Readonly<AtmosphereSettings>,
		/** Cambia ora, mese, meteo, foschia o nuvole. I valori fuori scala vengono riportati nei limiti. */
		set,
		/** Altezza del sole sull'orizzonte, in gradi. */
		get sunElevation() {
			return MathUtils.radToDeg(Math.asin(MathUtils.clamp(trueSun.y, -1, 1)));
		},
		/** Collega gli uniform di un `Water`: riflesso del sole e foschia seguono le impostazioni. Prima del primo frame. */
		bindWater(uniforms: Record<string, IUniform>) {
			const color = uniforms.sunColor.value as Color;
			waters.push({ color, base: color.clone() });
			color.multiply(lightRatio);
			uniforms.sunDirection.value = sun;
			Object.assign(uniforms, fogUniforms);
		},
		/** Forza un aggiornamento dopo una modifica di geometria o visibilità. */
		invalidate,
		update(dt: number, animated: readonly Mesh[] | null = null) {
			if (envDirty && performance.now() - envTime > ENV_INTERVAL) refreshEnv();
			sky.material.uniforms.time.value += dt;
			rain.update(dt);
			const moved = !lastView.equals(camera.matrixWorld);
			const changed = moved || dirty || reset;
			if (moved || reset) {
				lastView.copy(camera.matrixWorld);
				csm.update();
			}
			// In movimento le cascate lontane si alternano (vedi CADENCE). Dopo l'ultima variazione
			// si completa anche il loro aggiornamento prima di riusare tutte le mappe.
			frame++;
			for (let i = 0; i < csm.lights.length; i++) {
				const shadow = csm.lights[i].shadow;
				const frustum = shadow.getFrustum();
				// Se il modello è uscito dal volume, va cancellata anche la vecchia ombra.
				const casts = animated?.some((m) => !m.frustumCulled || m.intersectsFrustum(frustum)) ?? false;
				if (changed || casts || hadCaster[i]) pending[i] = true;
				hadCaster[i] = casts;
				const due = frame % cadence[i][0] === cadence[i][1];
				if (pending[i] && (reset || due)) {
					shadow.needsUpdate = true;
					pending[i] = false;
				}
			}
			reset = dirty = false;
			return changed || animated !== null;
		},
		/** Dopo un cambio di dimensioni o di proiezione della camera. */
		resize: refresh,
	};
}

export type Atmosphere = ReturnType<typeof createAtmosphere>;
