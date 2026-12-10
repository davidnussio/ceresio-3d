import { MathUtils, type PerspectiveCamera, Vector3 } from 'three';
import type { BuildingCollider } from './collision';
import type { GeoFrame } from './geo';

export type Mode = 'volo' | 'cammina';

const EYE = 1.7; // altezza occhi in modalità cammina
const GRAVITY = 9.81;
const STEP_HEIGHT = 0.5; // gradino massimo superabile camminando
const WALK_RADIUS = 0.35;
const FLY_RADIUS = 1.5;

/**
 * Controlli stile videogioco:
 *   clic = cattura mouse (Esc per liberarlo), oppure trascina per guardare
 *   WASD / frecce = muoversi, Spazio/E = su, Q/C = giù, Shift = veloce
 *   rotella = velocità, G = volo/cammina, N = attraversa edifici
 */
export class NavigatorControls {
	mode: Mode = 'volo';
	baseSpeed = 80; // m/s in volo
	yaw = 0;
	pitch = 0;
	readonly velocity = new Vector3();
	/** false mentre un altro sistema (es. il percorso) guida la camera. */
	enabled = true;

	private keys = new Set<string>();
	private dragging = false;
	private dragMoved = 0;
	private verticalSpeed = 0;
	private grounded = false;
	private probe = new Vector3();
	private normal = new Vector3();
	/** Collisione con gli edifici; null = nessuna. */
	collider: BuildingCollider | null = null;

	constructor(
		private camera: PerspectiveCamera,
		private dom: HTMLElement,
		private frame: GeoFrame,
	) {
		camera.rotation.order = 'YXZ';

		window.addEventListener('keydown', (e) => {
			if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
			this.keys.add(e.code);
			if (e.code === 'KeyG') this.toggleMode();
			if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
		});
		window.addEventListener('keyup', (e) => this.keys.delete(e.code));
		window.addEventListener('blur', () => this.keys.clear());

		dom.addEventListener('mousedown', (e) => {
			if (e.button !== 0 || !this.enabled) return;
			this.dragging = true;
			this.dragMoved = 0;
		});
		window.addEventListener('mouseup', () => {
			if (this.dragging && this.dragMoved < 4 && !this.locked) dom.requestPointerLock();
			this.dragging = false;
		});
		window.addEventListener('mousemove', (e) => {
			if (!this.enabled || (!this.locked && !this.dragging)) return;
			this.dragMoved += Math.abs(e.movementX) + Math.abs(e.movementY);
			const s = this.locked ? 0.0022 : 0.004;
			this.yaw -= e.movementX * s;
			this.pitch = MathUtils.clamp(this.pitch - e.movementY * s, -1.55, 1.55);
		});
		dom.addEventListener(
			'wheel',
			(e) => {
				e.preventDefault();
				if (!this.enabled) return;
				this.baseSpeed = MathUtils.clamp(this.baseSpeed * (e.deltaY > 0 ? 1 / 1.15 : 1.15), 2, 2000);
			},
			{ passive: false },
		);
	}

	/** Tasti premuti (codici fisici), letti anche da altri sistemi. */
	get pressed(): ReadonlySet<string> {
		return this.keys;
	}

	get locked() {
		return document.pointerLockElement === this.dom;
	}

	toggleMode() {
		this.mode = this.mode === 'volo' ? 'cammina' : 'volo';
		this.verticalSpeed = 0;
		this.velocity.set(0, 0, 0);
	}

	/** Posiziona la camera su un punto LV95, a una certa altezza sul terreno. */
	teleport(e: number, n: number, aboveGround: number, yawDeg: number, pitchDeg = -10) {
		const p = this.frame.toLocal(e, n, this.frame.heightAt(e, n), new Vector3());
		this.camera.position.set(p.x, p.y + aboveGround, p.z);
		this.yaw = yawDeg * MathUtils.DEG2RAD;
		this.pitch = pitchDeg * MathUtils.DEG2RAD;
		this.velocity.set(0, 0, 0);
		this.verticalSpeed = 0;
		if (aboveGround > 5) this.mode = 'volo';
	}

	private axis(pos: string[], neg: string[]) {
		return (pos.some((k) => this.keys.has(k)) ? 1 : 0) - (neg.some((k) => this.keys.has(k)) ? 1 : 0);
	}

	update(dt: number) {
		dt = Math.min(dt, 0.1);
		const cam = this.camera;
		cam.rotation.set(this.pitch, this.yaw, 0);

		const fwd = this.axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']);
		const side = this.axis(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']);
		const fast = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');

		const sinY = Math.sin(this.yaw);
		const cosY = Math.cos(this.yaw);
		const target = new Vector3();

		if (this.mode === 'volo') {
			const up = this.axis(['Space', 'KeyE'], ['KeyQ', 'KeyC']);
			const cp = Math.cos(this.pitch);
			// avanti segue lo sguardo (anche in verticale)
			target.set(-sinY * cp * fwd + cosY * side, Math.sin(this.pitch) * fwd + up, -cosY * cp * fwd - sinY * side);
			if (target.lengthSq() > 1) target.normalize();
			target.multiplyScalar(this.baseSpeed * (fast ? 5 : 1));
			this.velocity.lerp(target, 1 - Math.exp(-dt * 6));
			// sotto-passi più corti del raggio, per non attraversare i muri ad alta velocità
			const dist = this.velocity.length() * dt;
			const steps = Math.max(1, Math.ceil(dist / (FLY_RADIUS * 0.5)));
			for (let i = 0; i < steps; i++) {
				cam.position.addScaledVector(this.velocity, dt / steps);
				if (this.collider) {
					const n = this.collider.pushOut(cam.position, FLY_RADIUS, this.normal);
					const into = this.velocity.dot(n);
					if (into < 0) this.velocity.addScaledVector(n, -into); // scivola lungo il muro
				}
			}

			const ground = this.frame.groundY(cam.position.x, cam.position.z) + 2;
			if (cam.position.y < ground) {
				cam.position.y = ground;
				this.velocity.y = Math.max(this.velocity.y, 0);
			}
		} else {
			target.set(-sinY * fwd + cosY * side, 0, -cosY * fwd - sinY * side);
			if (target.lengthSq() > 1) target.normalize();
			target.multiplyScalar(fast ? 12 : 4.5);
			this.velocity.lerp(target, 1 - Math.exp(-dt * 10));
			cam.position.x += this.velocity.x * dt;
			cam.position.z += this.velocity.z * dt;
			if (this.collider) this.walkCollide();

			if (this.grounded && this.keys.has('Space')) {
				this.verticalSpeed = 4.5;
				this.grounded = false;
			}
			this.verticalSpeed -= GRAVITY * dt;
			cam.position.y += this.verticalSpeed * dt;

			// suolo = terreno, oppure tetto/gradino di un edificio sotto i piedi
			let ground = this.frame.groundY(cam.position.x, cam.position.z) + EYE;
			if (this.collider) {
				const feet = this.probe.copy(cam.position);
				feet.y += STEP_HEIGHT - EYE;
				const roof = this.collider.surfaceBelow(feet, STEP_HEIGHT + 4);
				if (roof !== null && roof + EYE > ground) ground = roof + EYE;
			}
			if (cam.position.y <= ground) {
				cam.position.y = ground;
				this.verticalSpeed = 0;
				this.grounded = true;
			}
		}
	}

	/** Due sfere (ginocchia e testa): solo spinta orizzontale, la quota la gestisce la gravità. */
	private walkCollide() {
		const cam = this.camera.position;
		for (const h of [0.75, 1.35]) {
			this.probe.set(cam.x, cam.y - EYE + h, cam.z);
			const n = this.collider!.pushOut(this.probe, WALK_RADIUS, this.normal);
			cam.x = this.probe.x;
			cam.z = this.probe.z;
			n.y = 0;
			if (n.lengthSq() > 0) {
				n.normalize();
				const into = this.velocity.dot(n);
				if (into < 0) this.velocity.addScaledVector(n, -into);
			}
		}
	}
}
