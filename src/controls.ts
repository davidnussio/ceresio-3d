import { MathUtils, type PerspectiveCamera, Vector3 } from 'three';
import type { BuildingCollider } from './collision';
import type { GeoFrame } from './geo';

export type Mode = 'volo' | 'cammina';

const EYE = 1.7; // altezza occhi in modalità cammina
const GRAVITY = 9.81;
const STEP_HEIGHT = 0.5; // gradino massimo superabile camminando
const WALK_RADIUS = 0.35;
const FLY_RADIUS = 1.5;

// Volo: la velocità segue l'altezza dal suolo, così vicino a terra ci si muove piano e con
// precisione e in quota si copre strada. A CRUISE_HEIGHT vale la velocità di base.
const CRUISE_HEIGHT = 150;
const MIN_HEIGHT_FACTOR = 0.12;
const MAX_HEIGHT_FACTOR = 3;
const FAST = 4; // moltiplicatore con Shift
// Si parte dolcemente e ci si ferma in fretta (costanti in 1/s).
const ACCELERATE = 2.5;
const BRAKE = 6;

// Rotella: al massimo WHEEL_RATE scatti al secondo, con una piccola riserva per i primi.
const WHEEL_RATE = 5;
const WHEEL_BURST = 2;
let wheelBudget = WHEEL_BURST;
let wheelTime = 0;

/** Vero per la rotella a scatti di un mouse, falso per lo scorrimento continuo di un trackpad. */
export function isWheelNotch(e: WheelEvent): boolean {
	const legacy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
	return e.deltaMode !== 0 || (!!legacy && legacy % 120 === 0);
}

/**
 * Traduce un evento della rotella in "scatti" (positivo = avanti / più veloce), uguali per
 * mouse e trackpad. Un trackpad manda decine di eventi per gesto, più quelli dell'inerzia:
 * contarli come scatti di rotella farebbe schizzare la velocità di centinaia di volte.
 * Qui contano in proporzione allo spostamento, e in ogni caso c'è un tetto al secondo.
 */
export function wheelSteps(e: WheelEvent): number {
	let steps: number;
	if (e.ctrlKey) steps = -e.deltaY / 12; // pizzico sul trackpad: rotella con ctrlKey e valori piccoli
	else if (isWheelNotch(e)) steps = -Math.sign(e.deltaY); // rotella a scatti
	else steps = -e.deltaY / 200; // scorrimento a due dita, in pixel
	steps = MathUtils.clamp(steps, -1, 1);

	wheelBudget = Math.min(WHEEL_BURST, wheelBudget + ((e.timeStamp - wheelTime) / 1000) * WHEEL_RATE);
	wheelTime = e.timeStamp;
	const used = Math.min(Math.abs(steps), wheelBudget);
	wheelBudget -= used;
	return Math.sign(steps) * used;
}

/**
 * Controlli stile videogioco:
 *   clic = cattura mouse (Esc per liberarlo), oppure trascina per guardare
 *   WASD / frecce = muoversi, Spazio/E = su, Q/C = giù, Shift = veloce
 *   rotella, due dita o pizzico = velocità, G = volo/cammina, N = attraversa edifici
 */
export class NavigatorControls {
	mode: Mode = 'volo';
	baseSpeed = 50; // m/s in volo a CRUISE_HEIGHT dal suolo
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
	/** Ingresso analogico dei controlli touch, da -1 a 1: si somma ai tasti. */
	readonly analog = { forward: 0, right: 0, up: 0 };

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

		// Solo mouse e penna: il touch ha i suoi controlli (touch.ts), che chiamano look().
		dom.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch' || e.button !== 0 || !this.enabled) return;
			this.dragging = true;
			this.dragMoved = 0;
		});
		window.addEventListener('pointerup', (e) => {
			if (e.pointerType === 'touch') return;
			if (this.dragging && this.dragMoved < 4 && !this.locked) dom.requestPointerLock();
			this.dragging = false;
		});
		window.addEventListener('pointermove', (e) => {
			if (e.pointerType === 'touch' || !this.enabled || (!this.locked && !this.dragging)) return;
			this.dragMoved += Math.abs(e.movementX) + Math.abs(e.movementY);
			this.look(e.movementX, e.movementY, this.locked ? 0.0022 : 0.004);
		});
		dom.addEventListener(
			'wheel',
			(e) => {
				e.preventDefault();
				if (!this.enabled) return;
				this.scaleSpeed(1.15 ** wheelSteps(e));
			},
			{ passive: false },
		);
	}

	/** Ruota lo sguardo di (dx, dy) pixel. */
	look(dx: number, dy: number, perPixel = 0.004) {
		if (!this.enabled) return;
		this.yaw -= dx * perPixel;
		this.pitch = MathUtils.clamp(this.pitch - dy * perPixel, -1.55, 1.55);
	}

	/** Moltiplica la velocità di volo di base. */
	scaleSpeed(factor: number) {
		this.baseSpeed = MathUtils.clamp(this.baseSpeed * factor, 2, 600);
	}

	/** Tasti premuti (codici fisici), letti anche da altri sistemi; il joystick touch conta come WASD. */
	get pressed(): ReadonlySet<string> {
		const a = this.analog;
		if (Math.abs(a.forward) < 0.4 && Math.abs(a.right) < 0.4) return this.keys;
		const keys = new Set(this.keys);
		if (a.forward > 0.4) keys.add('KeyW');
		if (a.forward < -0.4) keys.add('KeyS');
		if (a.right > 0.4) keys.add('KeyD');
		if (a.right < -0.4) keys.add('KeyA');
		return keys;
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

		const a = this.analog;
		const fwd = MathUtils.clamp(this.axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']) + a.forward, -1, 1);
		const side = MathUtils.clamp(this.axis(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']) + a.right, -1, 1);
		const fast = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');

		const sinY = Math.sin(this.yaw);
		const cosY = Math.cos(this.yaw);
		const target = new Vector3();

		if (this.mode === 'volo') {
			const up = MathUtils.clamp(this.axis(['Space', 'KeyE'], ['KeyQ']) + a.up, -1, 1);
			const cp = Math.cos(this.pitch);
			// avanti segue lo sguardo (anche in verticale)
			target.set(-sinY * cp * fwd + cosY * side, Math.sin(this.pitch) * fwd + up, -cosY * cp * fwd - sinY * side);
			if (target.lengthSq() > 1) target.normalize();
			const height = cam.position.y - this.frame.groundY(cam.position.x, cam.position.z);
			const byHeight = MathUtils.clamp(height / CRUISE_HEIGHT, MIN_HEIGHT_FACTOR, MAX_HEIGHT_FACTOR);
			target.multiplyScalar(this.baseSpeed * byHeight * (fast ? FAST : 1));
			const rate = target.lengthSq() > this.velocity.lengthSq() ? ACCELERATE : BRAKE;
			this.velocity.lerp(target, 1 - Math.exp(-dt * rate));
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

			if (this.grounded && (this.keys.has('Space') || a.up > 0.5)) {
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
