import { type Atmosphere, type AtmosphereSettings, DEFAULT_SETTINGS, HAZE_RANGE, visibility, WEATHER, type WeatherId } from './atmosphere';
import { profiles, type Graphics, type Profile } from './graphics';
import './atmospherePanel.css';

const STORAGE_KEY = 'ceresio3d.atmosfera';
const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
/** Tasti che un cursore o un pulsante usano per sé: non devono anche muovere la camera. */
/** Scorrimento del tempo: minuti simulati al secondo, cioè un giorno in due minuti. */
const PLAY_RATE = 12;
/** A notte fonda cambia poco: la si attraversa più in fretta. */
const NIGHT_RATE = 4;
const OWN_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space', 'Enter'];

// Il cursore della foschia è logaritmico: da un'aria tersa (450 km) alla nebbia fitta (140 m).
const hazeSpan = Math.log(HAZE_RANGE[1] / HAZE_RANGE[0]);
const hazeFromSlider = (v: number) => HAZE_RANGE[0] * Math.exp((v / 100) * hazeSpan);
const hazeToSlider = (haze: number) => (Math.log(haze / HAZE_RANGE[0]) / hazeSpan) * 100;

const clock = (minutes: number) => `${Math.floor(minutes / 60)}:${String(Math.floor(minutes % 60)).padStart(2, '0')}`;
function distance(meters: number) {
	if (meters >= 10000) return `${Math.round(meters / 1000)} km`;
	if (meters >= 1000) return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
	return `${Math.round(meters / 10) * 10} m`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, parent: HTMLElement, text = '', attrs: Record<string, string> = {}) {
	const node = document.createElement(tag);
	node.textContent = text;
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	parent.appendChild(node);
	return node;
}

function saved(): Partial<AtmosphereSettings> {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
		return typeof value === 'object' && value !== null ? value : {};
	} catch {
		return {};
	}
}

/**
 * Tasto 🌤 e pannello per ora del giorno, mese, meteo, foschia e nuvole (tasto L).
 * «Scorri» fa passare le ore da sole, anche a pannello chiuso.
 * Le scelte restano in localStorage; «Predefinito» torna alla luce dell'ortofoto.
 */
export function createAtmospherePanel(atmosphere: Atmosphere, graphics: Graphics, post: { readonly aa: string }) {
	atmosphere.set(saved());

	const toggleButton = el('button', document.body, '🌤', {
		id: 'sky-toggle',
		type: 'button',
		title: 'Luce, meteo e grafica (L)',
		'aria-label': 'Luce, meteo e grafica',
		'aria-expanded': 'false',
		'aria-controls': 'sky-panel',
	});
	const panel = el('section', document.body, '', { id: 'sky-panel', 'aria-label': 'Luce, meteo e grafica', hidden: '' });

	const header = el('header', panel);
	el('h2', header, 'Luce, meteo e grafica');
	const close = el('button', header, '✕', { type: 'button', class: 'close', 'aria-label': 'Chiudi' });

	// Meteo: solo icone, il nome di quello scelto sta nel riepilogo in fondo
	const weatherGroup = el('div', panel, '', { class: 'weather', role: 'group', 'aria-label': 'Meteo' });
	const weatherButtons = (Object.keys(WEATHER) as WeatherId[]).map((id) => {
		const [icon, ...name] = WEATHER[id].label.split(' ');
		const button = el('button', weatherGroup, icon, { type: 'button', title: name.join(' '), 'aria-label': name.join(' ') });
		button.addEventListener('click', () => change({ weather: id, haze: WEATHER[id].haze, clouds: WEATHER[id].clouds }));
		return { id, button };
	});

	const slider = (label: string, max: number, step: number, read: (v: number) => Partial<AtmosphereSettings>) => {
		const row = el('label', panel, '', { class: 'row' });
		el('span', row, label);
		const input = el('input', row, '', { type: 'range', min: '0', max: String(max), step: String(step) });
		const output = el('output', row);
		input.addEventListener('input', () => change(read(input.valueAsNumber)));
		// dopo il trascinamento la tastiera torna alla navigazione
		input.addEventListener('pointerup', () => input.blur());
		return { input, output };
	};
	const time = slider('Ora', 1435, 5, (v) => ({ minutes: v }));
	const month = slider('Mese', 11, 1, (v) => ({ month: v + 1 }));
	const haze = slider('Foschia', 100, 1, (v) => ({ haze: hazeFromSlider(v) }));
	const clouds = slider('Nuvole', 100, 1, (v) => ({ clouds: v / 100 }));

	const graphicsRow = el('label', panel, '', { class: 'graphics' });
	el('span', graphicsRow, 'Grafica');
	const select = el('select', graphicsRow, '', { id: 'graphics-profile' });
	for (const [value, label] of Object.entries(profiles)) el('option', select, label, { value });
	select.value = graphics.mode;
	select.addEventListener('change', () => graphics.set(select.value as Profile));
	const detail = el('div', panel, '', { class: 'graphics-detail' });
	let lastProfile = '';
	const syncProfile = () => {
		if (panel.hidden) return;
		const text = [profiles[graphics.active], post.aa, graphics.compact ? 'alberi ridotti' : ''].filter(Boolean).join(' · ');
		if (text !== lastProfile) detail.textContent = lastProfile = text;
	};

	const footer = el('footer', panel);
	const summary = el('p', footer, '', { 'aria-live': 'polite' });
	const play = el('button', footer, '▶ Scorri', { type: 'button', title: 'Fa scorrere le ore: un giorno in due minuti', 'aria-pressed': 'false' });
	const reset = el('button', footer, '↺ Predefinito', { type: 'button', title: "Torna alla luce dell'ortofoto" });

	const sync = () => {
		const s = atmosphere.settings;
		for (const { id, button } of weatherButtons) button.setAttribute('aria-pressed', String(id === s.weather));
		time.input.value = String(s.minutes);
		time.output.textContent = clock(s.minutes);
		month.input.value = String(s.month - 1);
		month.output.textContent = MONTHS[s.month - 1];
		const view = distance(visibility(s.haze));
		haze.input.value = String(hazeToSlider(s.haze));
		haze.input.setAttribute('aria-valuetext', `visibilità ${view}`);
		haze.output.textContent = view;
		clouds.input.value = String(Math.round(s.clouds * 100));
		clouds.output.textContent = `${Math.round(s.clouds * 100)} %`;
		const elevation = Math.round(atmosphere.sunElevation);
		const name = WEATHER[s.weather].label.split(' ').slice(1).join(' ');
		summary.textContent = `${name} · ${elevation > 0 ? `sole a ${elevation}°` : "sole sotto l'orizzonte"} · visibilità ${view}`;
	};

	const save = () => {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(atmosphere.settings));
		} catch {
			// navigazione privata o spazio esaurito: le scelte valgono solo per questa visita
		}
	};
	function change(patch: Partial<AtmosphereSettings>) {
		atmosphere.set(patch);
		save();
		sync();
	}

	// Scorrimento del tempo: va avanti anche a pannello chiuso, il tasto 🌤 lo segnala con un bordo
	let playing = false;
	let last = 0;
	const tick = (now: number) => {
		if (!playing) return;
		const dt = Math.min((now - last) / 1000, 0.25); // dopo una pausa (scheda in secondo piano) niente salti
		last = now;
		const rate = PLAY_RATE * (atmosphere.sunElevation < -10 ? NIGHT_RATE : 1);
		atmosphere.set({ minutes: atmosphere.settings.minutes + rate * dt });
		if (!panel.hidden) sync();
		requestAnimationFrame(tick);
	};
	const setPlaying = (on: boolean) => {
		if (on === playing) return;
		playing = on;
		play.textContent = on ? '⏸ Ferma' : '▶ Scorri';
		play.setAttribute('aria-pressed', String(on));
		toggleButton.classList.toggle('playing', on);
		summary.setAttribute('aria-live', on ? 'off' : 'polite'); // mentre scorre il riepilogo cambia a ogni frame
		if (on) {
			last = performance.now();
			requestAnimationFrame(tick);
		} else change({ minutes: Math.round(atmosphere.settings.minutes / 5) * 5 }); // di nuovo sui passi del cursore
	};

	const toggle = (open = panel.hidden) => {
		if (open) sync();
		panel.hidden = !open;
		toggleButton.setAttribute('aria-expanded', String(open));
		// con il mouse catturato non si potrebbe usare il pannello
		if (open && document.pointerLockElement) document.exitPointerLock();
	};

	toggleButton.addEventListener('click', () => toggle());
	close.addEventListener('click', () => toggle(false));
	play.addEventListener('click', () => setPlaying(!playing));
	reset.addEventListener('click', () => {
		setPlaying(false);
		change({ ...DEFAULT_SETTINGS });
		localStorage.removeItem(STORAGE_KEY);
	});
	for (const node of [panel, toggleButton])
		node.addEventListener('keydown', (e) => {
			if (e.code === 'Escape' && !panel.hidden) {
				toggle(false);
				e.stopPropagation();
			} else if (OWN_KEYS.includes(e.code)) e.stopPropagation();
		});
	window.addEventListener('keydown', (e) => {
		if (e.code === 'KeyL' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) toggle();
	});

	sync();
	return { toggle, syncProfile };
}
