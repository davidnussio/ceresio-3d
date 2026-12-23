import {
	type Camera,
	HalfFloatType,
	LinearFilter,
	type Scene,
	ShaderMaterial,
	type Texture,
	UnsignedByteType,
	Vector2,
	type WebGLRenderer,
	WebGLRenderTarget,
} from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Resa finale: la scena in un buffer HDR con MSAA, un alone leggero sui riflessi del sole, poi tone
 * mapping e spazio colore, tutto nell'ultimo passaggio che scrive sullo schermo.
 *
 * Il buffer con MSAA si scrive una volta sola. L'EffectComposer di three.js ci tornava sopra per sommare
 * l'alone: su una scheda grafica che lavora a riquadri (Apple, telefoni) riaprire un buffer multicampione
 * vuol dire ricaricarlo e riscriverlo per intero, e a schermo pieno costava più del resto della scena.
 * Qui l'alone si calcola in buffer piccoli e si somma mentre si scrive il pixel finale.
 *
 * L'alone: i pixel più luminosi di `THRESHOLD`, ridotti a metà della risoluzione CSS e poi ancora tre
 * volte, sfocati a ogni livello e sommati. Senza buffer a virgola mobile (alcuni smartphone) si resta a
 * 8 bit, senza alone.
 */
const LEVELS = [0.68, 0.64, 0.6, 0.56]; // peso di ogni livello dell'alone, dal più nitido al più largo
const STRENGTH = 0.1;
const THRESHOLD = 1.4;

const VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

/** Riduce l'immagine: quattro letture bilineari coprono i texel sotto ogni pixel del buffer più piccolo. */
const REDUCE = /* glsl */ `
uniform sampler2D tSource;
uniform vec2 uTexel; // un texel dell'immagine di partenza
uniform float uThreshold; // < 0: copia; altrimenti tiene solo i pixel più luminosi
varying vec2 vUv;
vec3 pick( vec2 offset ) {
	vec3 c = texture2D( tSource, vUv + offset * uTexel ).rgb;
	if ( uThreshold < 0.0 ) return c;
	// un riflesso di un pixel solo non deve accendere tutto l'alone
	return min( c, vec3( 64.0 ) ) * smoothstep( uThreshold, uThreshold + 0.01, dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) );
}
void main() {
	gl_FragColor = vec4( 0.25 * ( pick( vec2( -1.0, -1.0 ) ) + pick( vec2( 1.0, -1.0 ) ) + pick( vec2( -1.0, 1.0 ) ) + pick( vec2( 1.0, 1.0 ) ) ), 1.0 );
}`;

/** Sfocatura gaussiana in una direzione: nove texel con cinque letture bilineari. */
const BLUR = /* glsl */ `
uniform sampler2D tSource;
uniform vec2 uStep; // un texel, nella direzione della sfocatura
varying vec2 vUv;
void main() {
	vec3 c = texture2D( tSource, vUv ).rgb * 0.2270270270;
	c += ( texture2D( tSource, vUv + uStep * 1.3846153846 ).rgb + texture2D( tSource, vUv - uStep * 1.3846153846 ).rgb ) * 0.3162162162;
	c += ( texture2D( tSource, vUv + uStep * 3.2307692308 ).rgb + texture2D( tSource, vUv - uStep * 3.2307692308 ).rgb ) * 0.0702702703;
	gl_FragColor = vec4( c, 1.0 );
}`;

const OUTPUT = /* glsl */ `
uniform sampler2D tScene;
${LEVELS.map((_, i) => `uniform sampler2D tGlow${i};`).join('\n')}
varying vec2 vUv;
void main() {
	gl_FragColor = vec4( texture2D( tScene, vUv ).rgb, 1.0 );
	#ifdef GLOW
		gl_FragColor.rgb += ${STRENGTH.toFixed(3)} * ( ${LEVELS.map((w, i) => `${w.toFixed(2)} * texture2D( tGlow${i}, vUv ).rgb`).join(' + ')} );
	#endif
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}`;

export function createPost(renderer: WebGLRenderer, scene: Scene, camera: Camera) {
	// Senza buffer a virgola mobile (alcuni smartphone) si resta a 8 bit: niente alone sui riflessi.
	const hdr = renderer.extensions.has('EXT_color_buffer_half_float') || renderer.extensions.has('EXT_color_buffer_float');
	// L'antialiasing lo fa questo buffer (MSAA), non il canvas.
	const target = new WebGLRenderTarget(1, 1, { type: hdr ? HalfFloatType : UnsignedByteType, samples: 4 });
	const small = () => new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter });
	const glow = hdr ? LEVELS.map(() => ({ a: small(), b: small() })) : [];

	const material = (fragmentShader: string, uniforms: Record<string, { value: unknown }>, defines: Record<string, string> = {}) =>
		new ShaderMaterial({ vertexShader: VERTEX, fragmentShader, uniforms, defines, depthTest: false, depthWrite: false, toneMapped: false });
	const reduce = material(REDUCE, { tSource: { value: null }, uTexel: { value: new Vector2() }, uThreshold: { value: -1 } });
	const blur = material(BLUR, { tSource: { value: null }, uStep: { value: new Vector2() } });
	const output = material(
		OUTPUT,
		{ tScene: { value: target.texture }, ...Object.fromEntries(glow.map((g, i) => [`tGlow${i}`, { value: g.a.texture }])) },
		hdr ? { GLOW: '' } : {},
	);
	output.toneMapped = true; // l'unico passaggio che applica tone mapping ed esposizione del renderer
	const quad = new FullScreenQuad(reduce);

	const draw = (shader: ShaderMaterial, to: WebGLRenderTarget | null) => {
		quad.material = shader;
		renderer.setRenderTarget(to);
		quad.render(renderer);
	};

	return {
		hdr,
		/** `width` e `height` in pixel CSS; `ratio` è la densità con cui si disegna la scena. */
		setSize(width: number, height: number, ratio: number) {
			target.setSize(Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio)));
			// l'alone è sfocato: lo si calcola dalla risoluzione CSS in giù anche sui display ad alta densità
			glow.forEach((g, i) => {
				const w = Math.max(1, Math.round(width / 2 ** (i + 1)));
				const h = Math.max(1, Math.round(height / 2 ** (i + 1)));
				g.a.setSize(w, h);
				g.b.setSize(w, h);
			});
		},
		render() {
			renderer.setRenderTarget(target);
			renderer.render(scene, camera);
			let source: Texture = target.texture;
			let width = target.width;
			let height = target.height;
			glow.forEach((g, i) => {
				// le quattro letture stanno a un texel e mezzo dal centro se si scende a un quarto, a mezzo se a metà
				const spread = Math.max(0.5, width / g.a.width / 2 - 0.5);
				reduce.uniforms.tSource.value = source;
				reduce.uniforms.uTexel.value.set(spread / width, spread / height);
				reduce.uniforms.uThreshold.value = i ? -1 : THRESHOLD;
				draw(reduce, g.a);
				blur.uniforms.tSource.value = g.a.texture;
				blur.uniforms.uStep.value.set(1 / g.a.width, 0);
				draw(blur, g.b);
				blur.uniforms.tSource.value = g.b.texture;
				blur.uniforms.uStep.value.set(0, 1 / g.a.height);
				draw(blur, g.a);
				source = g.a.texture;
				width = g.a.width;
				height = g.a.height;
			});
			draw(output, null);
		},
	};
}
