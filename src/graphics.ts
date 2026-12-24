import { Matrix4, type Camera } from 'three';
import { SLOW_MS } from './resolution';

export const profiles = { auto: 'Automatica', quality: 'Qualità', balanced: 'Bilanciato', performance: 'Prestazioni' };
export type Profile = keyof typeof profiles;
type Active = Exclude<Profile, 'auto'>;
const KEY = 'ceresio3d.graphics';

/**
 * Modalità automatica. A camera ferma si disegna con MSAA: il frame costa meno (le ombre non si
 * ridisegnano) ed è lì che i bordi si guardano. In movimento si parte da MSAA e si scende di un
 * gradino solo quando serve: prima FXAA, poi (su desktop) le fasce corte degli alberi. La risoluzione
 * adattiva (src/resolution.ts) interviene per ultima.
 *
 * Si misura a finestre di circa 0,9 s di movimento, senza contare gli scatti isolati: un frame lungo
 * per un caricamento non migliora togliendo lavoro alla scheda grafica. Si scende dopo due finestre
 * lente di fila. Dopo ogni gradino si guarda quanto è sceso il tempo per frame: se è sceso poco (lo
 * schermo va a 50 Hz, il browser limita i frame per risparmiare batteria, il limite è il codice) il
 * gradino si annulla e per un po' non si riprova, così non si perde nitidezza per niente. Che il
 * limite sia la scheda grafica lo dice solo questa prova: né il tempo passato nel codice né il timer
 * della scheda grafica lo distinguono su tutti i browser.
 *
 * Il livello trovato resta dopo le pause: alla ripresa si riparte da lì, senza rifare i secondi
 * lenti, e a camera ferma le fasce degli alberi non si muovono. Si prova a risalire dopo qualche
 * secondo a ritmo pieno; se la risalita non regge, la prossima aspetta il doppio. Dopo un
 * teletrasporto la scena è un'altra e si riparte da MSAA.
 */
const WINDOW = 0.9; // s di movimento per misura
const FAST_MS = 1000 / 59; // da qui in su il ritmo è pieno
const MIN_GAIN = 0.08; // un gradino in giù deve togliere almeno questa parte del tempo per frame
const HOLD = 20; // s: dopo un gradino inutile, quanto si aspetta prima di riprovare (poi il doppio)
const HOLD_MAX = 300;
const RECOVERY = 8; // s a ritmo pieno prima di provare a risalire (poi il doppio)
const RECOVERY_MAX = 60;
const RETRY = 6; // s: un gradino in giù così presto dopo una risalita dice che la risalita è fallita
const REST = 0.9; // s di quiete prima di tornare a MSAA
const JUMP = 100; // m in un frame: un teletrasporto
const WARM_UP = 4; // s dopo che la scena si è mostrata: i frame sono lenti per i caricamenti

/** Un gradino della modalità automatica. `settle`: s da non misurare dopo il cambio. */
type Step = { on: boolean; settle: number; hold: number; until: number };
const step = (settle: number): Step => ({ on: false, settle, hold: HOLD, until: 0 });

/** Tempo medio per frame, in ms, senza gli scatti isolati (oltre due volte e mezza la mediana). */
function steady(times: number[]) {
	const median = [...times].sort((a, b) => a - b)[times.length >> 1];
	let sum = 0;
	let count = 0;
	for (const ms of times) {
		if (ms > 2.5 * median) continue;
		sum += ms;
		count++;
	}
	return sum / count;
}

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
	const view = new Matrix4();
	const fxaa = step(0.3); // i buffer appena cambiati falsano i primi frame
	const bands = step(1.8); // le fasce degli alberi si spostano in 1,5 s (src/trees.ts)
	const ladder = handheld ? [fxaa] : [fxaa, bands]; // su touch le fasce sono già corte
	let clock = 0; // s da quando la scena si vede
	let travel = 0, idle = 0;
	let resting = true; // camera ferma da un po': MSAA
	let settle = 0, seconds = 0;
	const times: number[] = []; // ms dei frame della finestra
	let slow = 0; // finestre lente di fila
	let fast = 0; // s a ritmo pieno di fila
	let recovery = RECOVERY;
	let probed = -Infinity; // quando si è provato a risalire
	// ultimo gradino in giù, da giudicare alla prossima finestra
	let trial: { step: Step; cost: number } | null = null;
	const restart = () => {
		seconds = 0;
		times.length = 0;
	};
	const forget = () => {
		for (const s of ladder) s.on = false;
		trial = null;
		slow = fast = settle = 0;
		recovery = RECOVERY;
		probed = -Infinity;
		restart();
	};
	return {
		get mode() { return mode; },
		get active(): Active { return mode !== 'auto' ? mode : fxaa.on && !resting ? 'performance' : 'quality'; },
		get compact() { return mode === 'auto' ? handheld || bands.on : mode === 'performance'; },
		/** La risoluzione adattiva può scendere: in automatico solo quando non restano gradini da provare. */
		get allowLower() { return mode !== 'auto' || ladder.every((s) => s.on || clock < s.until); },
		set(value: Profile) {
			if (!Object.hasOwn(profiles, value) || value === mode) return;
			mode = value;
			forget();
			for (const s of ladder) Object.assign(s, { hold: HOLD, until: 0 });
			idle = travel = 0;
			resting = true;
			try { localStorage.setItem(KEY, value); } catch { /* resta per la sessione */ }
		},
		/**
		 * Da chiamare a ogni frame; dice se la camera si è mossa. Conta solo il movimento della camera:
		 * download, ombre e animazioni possono invalidare la scena anche quando la vista è immobile.
		 * `full`: la risoluzione adattiva è al massimo (in salita va prima lei, poi i gradini).
		 */
		update(camera: Camera, dt: number, full = true) {
			const to = camera.matrixWorld.elements;
			const from = view.elements;
			const jumped = Math.hypot(to[12] - from[12], to[13] - from[13], to[14] - from[14]) > JUMP;
			const moved = !view.equals(camera.matrixWorld);
			view.copy(camera.matrixWorld);
			if (jumped) forget();
			if (dt <= 0 || dt > 0.25 || document.hidden) return moved;
			clock += dt;
			if (mode !== 'auto') return moved;
			if (!moved) {
				idle += dt;
				if (idle > 0.12) travel = 0;
				if (idle >= REST) resting = true;
				return false;
			}
			idle = 0;
			travel += Math.min(dt, 0.05);
			if (resting) {
				if (travel < 0.1) return true;
				resting = false;
			}
			if (clock < WARM_UP) return true;
			if (settle > 0) {
				settle -= dt;
				return true;
			}
			seconds += dt;
			times.push(1000 * dt);
			if (seconds < WINDOW) return true;
			const span = seconds;
			const avg = steady(times);
			restart();

			// il gradino di prima ha reso?
			if (trial) {
				const judged = trial;
				trial = null;
				if (avg > SLOW_MS && (judged.cost - avg) / judged.cost < MIN_GAIN) {
					// No: il limite è altrove, e i gradini che seguono rendono meno di questo.
					judged.step.on = false;
					for (const s of ladder.slice(ladder.indexOf(judged.step))) s.until = clock + judged.step.hold;
					judged.step.hold = Math.min(HOLD_MAX, judged.step.hold * 2);
					settle = judged.step.settle;
					slow = fast = 0;
					return true;
				}
				judged.step.hold = HOLD;
			}

			slow = avg > SLOW_MS ? slow + 1 : 0;
			fast = avg <= FAST_MS ? fast + span : 0;
			if (slow >= 2) {
				const next = ladder.find((s) => !s.on && clock >= s.until);
				if (!next) return true; // resta la risoluzione adattiva
				recovery = clock - probed < RETRY ? Math.min(RECOVERY_MAX, recovery * 2) : RECOVERY;
				trial = { step: next, cost: avg };
				next.on = true;
				settle = next.settle;
				slow = fast = 0;
			} else if (fast >= recovery && full) {
				const last = ladder.filter((s) => s.on).pop();
				if (!last) return true;
				last.on = false;
				probed = clock;
				settle = last.settle;
				fast = 0;
			}
			return true;
		},
	};
}
export type Graphics = ReturnType<typeof createGraphics>;
