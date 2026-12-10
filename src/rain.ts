import { BufferAttribute, BufferGeometry, Color, LineSegments, ShaderMaterial, Vector3 } from 'three';

/** Riquadro attorno alla camera in cui cadono le gocce, in metri. */
const BOX = new Vector3(40, 30, 40);
const DROPS = 6000;
/** Velocità delle gocce (m/s): cadono a 11 m/s, con un po' di vento da sud-ovest. */
const VELOCITY = new Vector3(1.8, -11, -1.2);
/** Tempo di posa della scia: a 11 m/s fa mezzo metro. */
const STREAK = 0.045;

/**
 * Pioggia: scie che cadono in un riquadro che segue la camera. Ogni goccia ha un posto fisso nel
 * riquadro e rientra dal lato opposto quando ne esce, così non c'è niente da ricalcolare a ogni frame.
 */
export function createRain() {
	const position = new Float32Array(DROPS * 2 * 3);
	const end = new Float32Array(DROPS * 2);
	for (let i = 0; i < DROPS; i++) {
		const seed = [Math.random(), Math.random(), Math.random()];
		position.set(seed, i * 6);
		position.set(seed, i * 6 + 3);
		end[i * 2 + 1] = 1;
	}
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new BufferAttribute(position, 3));
	geometry.setAttribute('aEnd', new BufferAttribute(end, 1));

	const uniforms = {
		uBox: { value: BOX },
		uOffset: { value: new Vector3() },
		uStreak: { value: VELOCITY.clone().multiplyScalar(-STREAK) },
		uColor: { value: new Color(1, 1, 1) },
		uOpacity: { value: 0 },
	};
	const material = new ShaderMaterial({
		uniforms,
		transparent: true,
		depthWrite: false,
		fog: false,
		vertexShader: /* glsl */ `
			uniform vec3 uBox;
			uniform vec3 uOffset;
			uniform vec3 uStreak;
			attribute float aEnd;
			varying float vAlpha;
			void main() {
				// posto della goccia rispetto alla camera, dentro il riquadro
				vec3 p = mod( position * uBox + uOffset - cameraPosition, uBox ) - 0.5 * uBox;
				vAlpha = 1.0 - smoothstep( 0.25, 0.5, length( p ) / uBox.x );
				p += uStreak * aEnd;
				gl_Position = projectionMatrix * viewMatrix * vec4( p + cameraPosition, 1.0 );
			}`,
		fragmentShader: /* glsl */ `
			uniform vec3 uColor;
			uniform float uOpacity;
			varying float vAlpha;
			void main() {
				gl_FragColor = vec4( uColor, uOpacity * vAlpha );
			}`,
	});
	const object = new LineSegments(geometry, material);
	object.name = 'rain';
	object.frustumCulled = false;
	object.renderOrder = 10;
	object.visible = false;

	return {
		object,
		/** Colore delle scie (lineare): quello della foschia, un po' più chiaro. */
		color: uniforms.uColor.value,
		/** Da 0 (niente) a 1 (pioggia fitta). */
		setIntensity(intensity: number) {
			uniforms.uOpacity.value = 0.34 * intensity;
			object.visible = intensity > 0;
		},
		update(dt: number) {
			if (!object.visible) return;
			const o = uniforms.uOffset.value.addScaledVector(VELOCITY, dt);
			o.set(((o.x % BOX.x) + BOX.x) % BOX.x, ((o.y % BOX.y) + BOX.y) % BOX.y, ((o.z % BOX.z) + BOX.z) % BOX.z);
		},
	};
}
