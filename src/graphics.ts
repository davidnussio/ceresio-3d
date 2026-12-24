import { Matrix4, type Camera } from 'three';

export const profiles = { auto: 'Automatica', quality: 'Qualità', balanced: 'Bilanciato', performance: 'Prestazioni' };
export type Profile = keyof typeof profiles;
type Active = Exclude<Profile, 'auto'>;
const KEY = 'ceresio3d.graphics';

function saved(): Profile {
	try {
		const value = localStorage.getItem(KEY);
		if (value && Object.hasOwn(profiles, value)) return value as Profile;
	} catch { /* navigazione privata */ }
	return 'auto';
}

// Gli altri benchmark confrontano la pipeline originale a impostazioni costanti.
export const reference = import.meta.env.DEV && new URLSearchParams(location.search).has('benchmark');

export function createGraphics(handheld: boolean) {
	let mode: Profile = reference ? 'quality' : saved();
	let active: Active = mode === 'auto' ? 'quality' : mode;
	const view = new Matrix4();
	let travel = 0, idle = 0, seconds = 0, frames = 0, slow = 0, fast = 0;
	let compact = active === 'performance';
	let recovery = 8;
	const reset = () => { seconds = frames = slow = fast = 0; };
	function apply(next: Active, shorter = next === 'performance') {
		active = next;
		compact = shorter;
		reset();
	}
	return {
		get mode() { return mode; },
		get active() { return active; },
		get compact() { return compact || (handheld && mode === 'auto'); },
		get allowLower() { return mode !== 'auto' || (active === 'performance' && (compact || handheld)); },
		set(value: Profile) {
			if (!Object.hasOwn(profiles, value) || value === mode) return;
			mode = value;
			idle = travel = 0;
			recovery = 8;
			apply(mode === 'auto' ? 'quality' : mode);
			try { localStorage.setItem(KEY, value); } catch { /* resta per la sessione */ }
		},
		// Conta solo il movimento della camera. Download, ombre e animazioni
		// possono invalidare la scena anche quando la vista è immobile.
		update(camera: Camera, dt: number) {
			const moved = !view.equals(camera.matrixWorld);
			view.copy(camera.matrixWorld);
			if (mode !== 'auto' || dt <= 0 || dt > 0.25 || document.hidden) return moved;
			if (moved) {
				travel += Math.min(dt, 0.05);
				idle = 0;
			} else {
				idle += dt;
				if (idle > 0.12) travel = 0;
				if (idle >= 0.9 && active !== 'quality') apply('quality');
				return false;
			}
			if (active === 'quality') {
				if (travel >= 0.1) apply('balanced');
				return moved;
			}
			// Due finestre lente per scendere di un gradino. Prima FXAA,
			// poi fasce più corte. La risoluzione adattiva interviene per ultima.
			seconds += dt;
			frames++;
			if (seconds < 0.9) return moved;
			const fps = frames / seconds;
			slow = fps < 55 ? slow + 1 : 0;
			fast = fps >= 59 ? fast + seconds : 0;
			seconds = frames = 0;
			if (slow >= 2) {
				if (active === 'balanced') apply('performance', false);
				else if (!compact && !handheld) apply('performance');
			} else if (active === 'performance' && fast >= recovery) {
				apply(compact ? 'performance' : 'balanced', false);
				recovery = Math.min(60, recovery * 2);
			}
			return moved;
		},
	};
}
export type Graphics = ReturnType<typeof createGraphics>;
