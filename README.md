# Lugano 3D

Navigatore 3D di città ticinesi con three.js e dati swisstopo: oggi Lugano e Bellinzona.

## Città

| Città | Indirizzo | Area LV95 | Lago |
| --- | --- | --- | --- |
| Lugano | `?citta=lugano` (predefinita) | E 2707–2727, N 1092–1112 (20 × 20 km) | Ceresio a 270.75 m |
| Bellinzona | `?citta=bellinzona` | E 2718–2726, N 1113–1120 (8 × 7 km) | nessuno |

L'area di Lugano arriva a nord fino al Camoghè (2228 m; per averlo dentro serve anche l'est fino al
Gazzirola) e a ovest fino alla cresta dal Monte Lema al Tamaro, che dalla città chiude l'orizzonte. Dentro
il rettangolo ci sono anche 37 km² d'Italia senza dati swisstopo (Val Cavargna, Valsolda, la sponda sud del
ramo di Porlezza): lì il terreno viene dal Copernicus DEM e non ha edifici né alberi. A nord-ovest entra un
angolo di Lago Maggiore, che resta terreno piatto con la sua foto: l'acqua con i riflessi è solo il Ceresio.

Si cambia città dal selettore in alto a destra o, sul touch, dal menu ☰: la pagina si ricarica con
l'altra città. Ogni città ha i suoi dati in `public/data/<città>/` e il suo percorso salvato nel browser.

Per aggiungere una città: l'area va in `CITIES` in `scripts/prepare-data.mjs` (allineata al km), il resto
in `src/cities.ts` (nome, quota del lago se c'è, quota del fondovalle per la foschia, cinque punti di
interesse; il secondo è quello di partenza). Poi `pnpm prepare-data <città>`.

## Dati

- **Terreno**: swissALTI3D 2 m (ricampionato a 4 m), area 8 × 7 km per Bellinzona e 20 × 20 km per Lugano; le quote stanno in
  `terrain.dem`, a 16 bit (passi di 2–3 cm) e compresse: 2.8 MB a Bellinzona e 17 MB a Lugano, invece di 14 e 100 del Float32.
  Dove swissALTI3D non arriva, oltre confine, le quote sono del Copernicus DEM GLO-30 (30 m di passo), raccordate
  a quelle swisstopo in una fascia di 200 m (`scripts/copernicus.mjs`). `terrain.lod` ha lo scarto dei livelli di
  dettaglio, già calcolato
- **Ortofoto**: SWISSIMAGE via WMS: un'immagine di tutta l'area al massimo di 4096 px per lato (2 m/px a Bellinzona, 4.9 a Lugano),
  scritta a pezzi di 10 km (`overview-<colonna>_<riga>.jpg`: il servizio non dà 20 km in una richiesta) che la pagina riunisce in una
  texture, preceduta da una versione leggera con un quarto dei pixel per lato (`overview-low.jpg`); 1024 px per ogni km², caricati
  solo attorno alla camera; più i tile WMTS a 50, 25 e 10 cm/px caricati in streaming attorno alla camera
- **Toponimi**: swissNAMES3D via API geo.admin.ch (paesi, quartieri, vette con quota, lago, fiumi, valli)
- **Edifici**: swissBUILDINGS3D. Tutta l'area sta nel fondale preparato con i dati (edifici semplificati, pronti dal primo frame); da vicino arrivano in streaming i 3D Tiles completi da `3d.geo.admin.ch`, con tetti presi dalla foto aerea e facciate con finestre
- **Alberi**: posizione e altezza dal tileset swisstopo della vegetazione, anche questi nel fondale; chiome colorate con l'ortofoto
- **Luce**: sole con ombre a cascata, cielo con nuvole, luce ambiente dal cielo e foschia che si dirada con la quota
- **Minimappa**: ortofoto con posizione, cono di vista e toponimi swissNAMES3D, in basso a destra
- **Lago**: superficie d'acqua con riflessi in tempo reale, increspature animate e riflesso del sole
- **Resa**: HDR con ombre, alone leggero e tone mapping (vedi "Resa fotorealistica")

## Avvio

```bash
pnpm install
pnpm prepare-data   # scarica e prepara terreno, ortofoto, toponimi, griglia REFRAME e fondale (in public/data: 37 MB Bellinzona, 200 MB Lugano)
pnpm dev
```

`pnpm prepare-data bellinzona` prepara una sola città, `pnpm prepare-data -- --force` rigenera tutto.
Se cambia l'area di una città, terreno, vista d'insieme, toponimi e fondale si rifanno da soli (le ortofoto
dei km² già scaricate restano).
Aree, passo della griglia e risoluzione dell'ortofoto sono in cima a `scripts/prepare-data.mjs`.
Serve Node 24 o più recente: lo script del fondale importa `src/geo.ts` così com'è, perché i conti di
geodesia siano gli stessi della pagina. I file scaricati restano in `.cache`: circa 460 MB di quote
swissALTI3D e 310 MB di tile di edifici e alberi per le due città.

## Pubblicazione su GitHub Pages

`.github/workflows/pages.yml` pubblica il sito a ogni push su `main`: scarica i dati swisstopo (in cache tra un
deploy e l'altro, finché non cambiano `scripts/prepare-data.mjs`, `scripts/backdrop.mjs`, `scripts/copernicus.mjs` e `src/lake.ts`), esegue `pnpm build`
e carica `dist` su Pages. La build usa percorsi relativi (`--base ./`),
quindi funziona con qualsiasi nome di repository. Nelle impostazioni del repository, sotto Pages, la sorgente
deve essere "GitHub Actions". Per provare la build in locale sotto un sottopercorso come su Pages:

```bash
pnpm build && pnpm exec vite preview --base /ceresio-3d/
```

Pages lascia tenere ogni file al browser per 10 minuti (`Cache-Control: max-age=600`). Perché dopo un deploy
con dati nuovi nessuno veda quelli vecchi, o un misto di vecchi e nuovi, `vite.config.mjs` calcola
un'impronta di tutto `public/data` e la aggiunge come `?v=…` a ogni file dei dati scaricato (`dataUrl` in
`src/geo.ts`, più le due richieste anticipate in `index.html`). Se i dati non cambiano, l'impronta resta
la stessa e la cache del browser vale ancora. `pnpm dev` calcola l'impronta all'avvio; se manca (un
server avviato prima della configurazione) i file si scaricano senza versione.

## Comandi

| Tasto | Azione |
| --- | --- |
| Clic | cattura il mouse (Esc per liberarlo) |
| Trascina | guarda intorno senza catturare |
| W A S D / frecce | muoviti |
| Spazio · E / Q | sali / scendi (in modalità cammina Spazio salta) |
| Shift | veloce |
| Rotella · due dita o pizzico sul trackpad | velocità di volo |
| G | volo / cammina |
| N | collisione con gli edifici sì / no |
| B | mostra / nascondi edifici |
| 1 – 5 | punti di interesse della città |
| P | disegna un percorso dall'alto e fallo percorrere alla camera |
| M | mappa grande: clic per spostarti in quel punto, rotella o pizzico per lo zoom, trascina (o due dita sul trackpad) per scorrerla; Esc, M o un clic fuori la chiudono |
| C | copia negli appunti il link che riapre la scena in questo punto, con la stessa vista (vedi sotto) |
| Maiusc+C | aggiunge questo punto al link copiato: il primo è la partenza, l'ultimo l'arrivo |
| L | pannello «Luce, meteo e grafica» (anche dal tasto 🌤 in alto a destra): ora, mese, meteo, foschia, nuvole, profilo grafico |
| O | carica un modello `.glb` (si può anche trascinare il file sulla pagina: va nel punto in cui lo si lascia) |
| J · K | modello: portalo nel punto guardato (tenendo premuto J segue lo sguardo) / passa all'animazione successiva |
| H | nascondi / mostra aiuto, barra di stato e pannello del percorso (anche durante il percorso) |

### Aprire la scena in un punto

Con `e` e `n` (coordinate LV95) nell'indirizzo si parte da quel punto invece che dal luogo predefinito:

```
?e=2717230&n=1095640&quota=276&rotta=350&incl=4
?citta=bellinzona&e=2722250&n=1116955
```

| Parametro | Significato |
| --- | --- |
| `e`, `n` | coordinate LV95 del punto (vanno bene anche `E` e `N` maiuscole e i numeri scritti `2'717'230`) |
| `quota` | quota in m s.l.m.; se manca si parte in volo 150 m sopra il terreno, se è sotto il terreno si parte a piedi |
| `rotta` | direzione dello sguardo in gradi di bussola: 0 = nord, 90 = est (predefinita 0) |
| `incl` | inclinazione dello sguardo in gradi, negativa verso il basso (predefinita −15) |

Il tasto C (sul touch la voce «🔗 Copia link a questo punto» del menu) copia negli appunti l'indirizzo completo del
punto in cui ci si trova. Coordinate fuori dall'area della città vengono ignorate.

#### Partenza e arrivo

Il gruppo di parametri si può ripetere: il primo punto è la partenza, l'ultimo l'arrivo, quelli in mezzo le tappe.
Basta incollare in fondo a un link copiato i parametri di un altro, uniti da `&`:

```
?e=2717230&n=1095640&quota=276&rotta=350&incl=4&e=2719960&n=1096460&quota=950&rotta=250&incl=-14
?e=2717230&n=1095640&e=2719960&n=1096460
```

Con due o più punti la pagina si apre sul [percorso](#percorso-disegnato) che li unisce, visto dall'alto e pronto a
partire: si sceglie la modalità e si preme Invio. Del percorso contano solo `e` e `n` (quota e sguardo li decide la
modalità); uscendo con Esc si torna alla vista del primo punto. Un percorso arrivato da un link non sostituisce
quello salvato nel browser, a meno di modificarlo.

Per comporre il link senza scriverlo: C nel punto di partenza, poi Maiusc+C in ogni tappa e all'arrivo (sul touch
«➕ Aggiungi questo punto al link»). Ogni volta negli appunti c'è il link con tutti i punti presi fin lì; un nuovo C
ricomincia da capo.

### Profili grafici

Premi **L** o apri **🌤 Luce, meteo e grafica** dal menu touch. In **Grafica** scegli
il profilo. Sotto il selettore compaiono il profilo in uso e il filtro effettivo. La
preferenza resta nel browser, anche cambiando città.

| Profilo | Antialiasing | Alberi vicini / intermedi |
| --- | --- | --- |
| Qualità | MSAA 4× | 130 / 700 m |
| Bilanciato | MSAA 2× | 130 / 700 m |
| Prestazioni | FXAA | 90 / 400 m |
| Automatica (predefinita) | MSAA 4×, FXAA in movimento quando serve | adattivi, 90 / 400 m su touch |

In automatico (`src/graphics.ts`) la camera ferma usa MSAA 4×, e in movimento si resta lì
finché il ritmo tiene. Se due finestre consecutive di circa 0,9 s di movimento scendono sotto
55 fps si passa a FXAA; se il rallentamento continua, su desktop si accorciano anche le fasce
degli alberi. La risoluzione adattiva interviene per ultima. Gli scatti isolati, come un frame
lungo per un caricamento, non contano.

Dopo ogni gradino si misura quanto è sceso il tempo per frame. Se è sceso meno dell'8% e il
ritmo è ancora lento, il limite non è la scheda grafica (schermo a 50 Hz, frame limitati dal
browser per risparmiare batteria, codice lento): il gradino si annulla e non si riprova per
20 s, poi per il doppio, fino a 5 minuti.

Il livello trovato resta dopo le pause. Dopo 0,9 s di quiete torna MSAA 4×, alla ripresa si
riparte subito dal livello che serviva e le fasce degli alberi non si muovono a camera ferma.
Dopo un teletrasporto si riparte da MSAA 4×. In movimento si prova a risalire di un gradino
dopo 8 s a 59 fps o più; se la risalita non regge, la successiva aspetta il doppio, fino a
60 s.

Quando la GPU non supporta MSAA 2×, Bilanciato usa lo stesso filtro di Qualità. In assenza
di MSAA compatibile si usa FXAA.

Le fasce cambiano gradualmente in circa 1,5 s e la portata complessiva resta 2,2 km.
Le ombre degli alberi vicini usano il modello completo. Per le sole ombre intermedie si
usano un tronco e una chioma da 32 triangoli complessivi che condividono le posizioni
con il modello visibile. Sul touch restano attive solo le ombre vicine.

### Smartphone e tablet

Su schermi touch compaiono controlli propri (`src/touch.ts`):

| Gesto | Azione |
| --- | --- |
| Joystick in basso a sinistra | muoviti (poco spinto: piano) |
| Un dito sulla scena | guarda intorno; nel disegno del percorso sposta la mappa |
| Due dita | pizzico: velocità di volo; nel disegno zoom |
| ▲ ▼ in basso a destra | sali / scendi (a piedi ▲ salta) |
| ☰ in alto a sinistra | volo / a piedi, luoghi, mappa grande, link a questo punto, percorso, edifici, modello .glb, luce, meteo e grafica, altra città, info sì / no, aiuto |
| Tocco sulla minimappa | la allarga; pizzica per lo zoom, trascina per spostarla, un tocco porta in quel punto, un tocco fuori la chiude |

Il disegno del percorso ha i suoi pulsanti (modalità, velocità − / +, togli, svuota, parti, esci).

Su un telefono a pesare è la geometria, non i pixel: sul Pixel 10 Pro (PowerVR) gli fps sono gli stessi a
densità 0.75 e 1.5, e cambiano con il numero di vertici per frame. Per questo sui dispositivi touch:

| | Touch | Altrove |
| --- | --- | --- |
| Pixel per punto, al massimo | 1.5 | 2 |
| Ombre | 1024 px; in movimento le cascate si ridisegnano ogni 1, 2, 4 e 8 frame | 2048 px; ogni 1, 1, 2 e 4 frame |
| Alberi in automatico | modello di Blender entro 90 m, chioma con i ciuffi entro 400 m; fanno ombra entro 100 m | entro 130 m ed entro 700 m; fanno ombra entro 770 m |
| Livello a 1 m del fondale | entro 1.3 km | entro 2 km |
| Riflesso del lago | 512 px, in movimento al più 25 volte al secondo | 1024 px, a ogni frame |
| Elementi di facciata | entro 80 m | entro 130 m |

Sul Pixel 10 Pro, da Lugano centro: 60 fps a camera ferma (prima del fondale 32) e 59 ruotando (prima 23);
dal Monte Brè, con il bosco davanti, 51 e 49. Lo schermo va a 60 Hz. Si prova con
`adb reverse tcp:5173 tcp:5173` e la pagina di sviluppo aperta in Chrome.

In volo la velocità segue l'altezza dal suolo: vale quella di base a 150 m, scende fino a un ottavo vicino a
terra e sale fino al triplo in quota. Si parte dolcemente e ci si ferma in fretta. La rotella e il trackpad
cambiano la velocità di base in proporzione al gesto, con un tetto di cinque scatti (15% l'uno) al secondo.

## Note tecniche

- La scena usa un sistema locale est-alto-sud centrato sull'area. LV95 → WGS84 passa per una griglia
  di 1 km calcolata con il servizio REFRAME di swisstopo e interpolata, così terreno e 3D Tiles (ECEF)
  combaciano.
- I 3D Tiles di geo.admin.ch hanno la quota LN02 al posto di quella ellissoidica: il gruppo degli
  edifici è alzato dell'ondulazione del geoide (circa 50.4 m a Lugano), letta dalla griglia REFRAME di ogni città.
- Collisione con gli edifici: BVH (three-mesh-bvh) costruito al primo uso sui mesh dei tile in cache.
  In volo la camera è una sfera di 1.5 m con sotto-passi per non attraversare i muri; a piedi due sfere
  da 0.35 m più un raggio verso il basso, così si salgono gradini fino a 50 cm e si può stare sui tetti.
  Vale solo per gli edifici già scaricati.

- Livelli di dettaglio del terreno (`src/terrain.ts`): quattro griglie (passo 4, 8, 20 e 40 m), scelte per
  riquadri di 200 m, 25 per km². Per ogni riquadro e griglia si conosce lo scarto di quota rispetto alla
  griglia piena (98° percentile, perché il massimo è dominato da poche pareti di roccia): lo calcola la
  preparazione dei dati (`src/terrainLod.ts`, in `terrain.lod`), perché nella pagina costava 3 ms per km²,
  1.3 secondi prima del primo frame con i 400 km² di Lugano; a ogni frame il
  riquadro prende la griglia più grossolana il cui scarto proiettato resta sotto 2 pixel. Le griglie a 20 e
  40 m valgono per tutto il km². Scegliendo per km² interi, uno con un angolo vicino alla camera si
  disegnava tutto a 4 m, 125 mila triangoli: dal centro di Lugano il terreno passa da 2.2 a 0.5–0.6
  milioni di triangoli (da 7 senza livelli). I vertici di una griglia restano un buffer per km²: se ne
  disegnano i riquadri a cui tocca, a intervalli dell'indice, e ogni riquadro ha i suoi bordi verticali
  (skirt) che coprono le fessure verso un vicino a un'altra griglia. Le normali vengono sempre dalla
  griglia piena, così il rilievo resta nella luce anche sui livelli grossolani. La collisione usa la
  griglia piena.
- Memoria e avvio: all'avvio esiste solo la griglia a 40 m di ogni km². Le altre si costruiscono quando
  servono (pochi millisecondi per frame, tutte subito dopo un salto della camera) e si liberano dopo 8
  secondi senza essere mostrate; i buffer hanno normali e uv a 16 bit e non tengono una copia fuori dalla
  GPU. L'ortofoto di un km² si carica solo entro la distanza a cui un suo pixel ne copre più di uno a
  schermo (circa 2–3 km su un monitor, meno su un telefono): oltre basta la vista d'insieme. La distanza
  si calcola come se la vista d'insieme avesse almeno 3.2 m/px, anche a Lugano dove ne ha 4.9, e in memoria
  restano al massimo le 80 ortofoto più vicine (100 mentre la camera si sposta): su un monitor ad alta
  densità volando se ne accumulavano più di 200, oltre 1 GB. I km² senza la loro ortofoto, cioè tutti
  quelli lontani, usano lo stesso materiale: three.js rimanda tutte le uniform a ogni cambio di materiale,
  e con un materiale per km² il terreno lontano costava fino a 7 ms per frame di sole chiamate. `index.html`
  chiede `meta.json` e `terrain.dem` prima ancora che arrivi il codice della pagina. Un tile completo di
  edifici lascia la GPU dopo 10 secondi nascosto (i dati
  restano in memoria per le collisioni e three.js li rimanda quando serve), il fondale non tiene
  copie fuori dalla GPU. A Lugano dal punto di partenza le geometrie sulla GPU passano così da circa
  350 a 70 MB e le ortofoto dei km² da 300 a 130 MB.
- Edifici vicini (`src/buildingLod.ts`, `src/buildings.ts`): entro 700 m si vede il tile swisstopo completo.
  Per ogni tile tetti e muri sono uniti in un solo mesh (metà delle draw call). I tile si scaricano entro
  900 m dalla camera, ed entro 450 m anche alle spalle: girandosi la città vicina è già completa. Oltre i
  700 m vale il fondale (vedi «Fondale»). La collisione usa sempre il mesh completo.
- 3D Tiles (`src/tiles.ts`): un `TilesRenderer` con decoder Draco, i plugin per i glTF con metadati e per la
  suddivisione implicita di 3D Tiles 1.1, e `UpdateOnChangePlugin`: a camera ferma e senza tile nuovi l'albero
  dei tile non si attraversa. Il tileset degli edifici ha solo foglie a dettaglio pieno, quindi a decidere che
  cosa caricare è la distanza dalla camera, non l'errore dei nodi. Il tileset è 1.1 solo nel file radice, che
  rimanda a tileset 1.0: la libreria avvisa per ogni tileset 1.1, qui l'avviso esce solo se il file usa
  qualcosa che non si sa leggere (un'estensione obbligatoria sconosciuta, più contenuti per tile) e dice che cosa.
- Il lago (solo dove la città ne ha uno, `lakeLevel` in `src/cities.ts`) è un piano `Water` di three.js a 270.75 m: in swissALTI3D il Ceresio è piatto a 270.5 m e le
  rive partono da circa 271.2 m, quindi lungo le rive il terreno nasconde l'acqua da solo. Il fondale è il
  terreno in una fascia di 30 cm appena sotto l'acqua (`src/lake.ts`), e l'acqua c'è solo sopra le celle di
  100 m che ne contengono: l'area di Lugano scende anche sotto il Ceresio (Lago Maggiore e Piano di Magadino
  a 193–205 m, valle della Tresa) e un piano su tutta l'area li allagherebbe. La preparazione dei dati toglie
  dalla fascia i nodi di pendio che la attraversano. La griglia
  segue la curvatura terrestre e le increspature si attenuano con la distanza per evitare ripetizioni.
  Nel riflesso entrano gli edifici entro 600 m e gli alberi entro 500 m. Il riflesso si disegna prima della
  scena, non a metà (vedi «Resa finale»). A vista ferma e scena stabile, il lago lo riutilizza per circa
  1/12 di secondo. Le onde continuano a muoversi a ogni frame.

Dati © swisstopo. Le quote oltre confine sono del Copernicus DEM GLO-30: © DLR e.V. 2010–2014 e © Airbus
Defence and Space GmbH 2014–2018, forniti nell'ambito di COPERNICUS dall'Unione europea e dall'ESA; tutti i
diritti riservati.

## Fondale

I tileset swisstopo di edifici e alberi hanno un solo livello di dettaglio: caricati così, la scena parte
vuota e si riempie a pezzi, e girando la camera compaiono dal nulla prima i blocchi e poi i dettagli. Il
fondale toglie il «dal nulla»: `scripts/backdrop.mjs`, dentro `pnpm prepare-data`, scarica una volta tutti i
tile dell'area (a Lugano 8144 di edifici e 4577 di alberi) e ne ricava, per km²:

| File | Contenuto | Lugano | Quando si carica |
| --- | --- | --- | --- |
| `buildings/far-<E>_<N>.bin` | edifici con errore massimo di 4 m | 835 mila triangoli, 3.2 MB | tutti all'avvio, dal più vicino |
| `buildings/mid-<E>_<N>.bin` | gli stessi con errore massimo di 1 m | 4.0 milioni di triangoli, 11.1 MB | i km² entro 2.6 km dalla camera |
| `trees/<E>_<N>.bin` | posizione e altezza di ogni albero, tre byte l'uno | 2.1 milioni di alberi, 6.6 MB | i km² a portata degli alberi |

Più `buildings/index.json` e `trees/index.json` con l'elenco. I tile completi sono 15 milioni di triangoli.

La pagina (`src/backdrop.ts`) mostra il livello a 4 m oltre i 2 km, quello a 1 m tra 700 m e 2 km, e il tile
completo in streaming entro 700 m (su smartphone e tablet il livello a 1 m si ferma a 1.3 km). Ogni soglia sta dove l'errore del livello vale circa un pixel, e ogni
passaggio sostituisce un edificio che si vede già. Dentro un km² i triangoli sono raggruppati per tile, in
ordine di posizione: quando arriva il tile completo il suo intervallo si salta, e il resto del km² si
disegna in poche chiamate. Un vertice sono sei numeri a 16 bit (posizione, base e altezza dell'edificio,
numero dell'intonaco), compressi con meshoptimizer e gzip.

Perché un edificio lontano abbia lo stesso intonaco che avrà da vicino, lo script rifà i conti della pagina:
stesso decoder Draco (quello di three.js), stessa geodesia (`src/geo.ts`), stesso numero casuale per edificio.
Il confronto dalla console in sviluppo: le sfere dei tile veri e quelle del fondale differiscono di millimetri.

All'avvio la scena gira dietro la schermata di caricamento e si mostra quando attorno alla camera c'è tutto:
fondale, alberi a portata, tile completi dei dintorni con le loro finestre (al massimo 8 secondi di attesa).
Un km² del livello a 4 m arrivato dopo, su una connessione lenta, sale dal terreno invece di comparire.

Se la rete cade mentre un file del fondale o degli alberi si scarica, la pagina riprova da sola
(`src/retry.ts`): dopo 2, 5 e 15 secondi, poi ogni minuto, e subito quando il browser segnala che la rete è
tornata. Vale anche per i due indici: se mancano la scena parte lo stesso con i soli tile vicini e il resto
arriva quando si riesce a scaricarlo. Un file che manca davvero (un 404) o in un formato diverso non si
ritenta. In console compare un avviso per file, non uno per tentativo.

Se swisstopo pubblica una versione nuova degli edifici il fondale resta quello preparato finché non lo si
rigenera: i tile si riconoscono dal loro indirizzo senza la data, quindi continuano a corrispondere; un
edificio nuovo compare solo da vicino. `pnpm prepare-data -- --force` rifà tutto.

## Resa fotorealistica

- **Sole e ombre** (`src/atmosphere.ts`): il sole sta a sud-est, dove stava durante il volo dell'ortofoto, così le
  ombre calcolate cadono dalla stessa parte di quelle già presenti nella foto. Le ombre usano quattro cascate
  (70 m, 280 m, 1.1 km e 5.2 km dalla camera). In movimento le due più lontane si ridisegnano a turno.
  Il terreno che si vede non proietta ombre: ogni cascata dovrebbe ridisegnare interi km² al dettaglio
  scelto per la camera. Le proietta una copia a 20 m di passo (5 mila triangoli per km²) con ogni nodo alla
  quota più bassa dei dintorni: sta sempre sotto il terreno vero, quindi non mette in ombra quello che è al
  sole; l'ombra di una collina comincia qualche metro dopo e un muretto non ne fa. Del fondale fa ombra solo
  il livello a 1 m.
  A vista ferma le mappe restano in memoria e si aggiornano quando cambiano luce, geometria o visibilità.
  Per i modelli animati si aggiornano le cascate in cui possono proiettare un’ombra.
- **Luce, meteo e grafica** (`src/atmospherePanel.ts`, tasto L): ora del giorno e mese spostano il sole sul suo percorso
  vero a 46° nord; verso l'orizzonte la luce si arrossa e cala, di notte resta una luna fissa a sud-sud-ovest e
  l'esposizione si alza come fa l'occhio. Il meteo (sereno, variabile, coperto, pioggia, nebbia) regola nuvole,
  luce diretta, grigio del cielo e altezza della foschia; la nebbia è foschia fitta che resta nel fondovalle, la
  pioggia (`src/rain.ts`) sono scie in un riquadro di 40 m che segue la camera. Foschia e nuvole hanno un cursore
  proprio. «▶ Scorri» fa passare le ore da sole, un giorno in due minuti (la notte fonda quattro volte più in
  fretta), anche a pannello chiuso: il tasto 🌤 resta bordato finché il tempo scorre. Le scelte restano in `localStorage`; «Predefinito» torna alle 11:35 di aprile, la luce dell'ortofoto.
  Le ombre già presenti nella foto restano dove sono: a un'altra ora quelle calcolate cadono altrove.
- **Cielo, luce ambiente e foschia**: il cielo è lo `Sky` di three.js con le nuvole. Da una sua copia senza disco
  solare si ricavano la mappa ambiente (luce diffusa e riflessi nei vetri) e il colore dell'orizzonte, a cui tende
  la foschia: le montagne lontane sfumano nel cielo. La foschia sostituisce i frammenti di shader della nebbia di
  three.js e si dirada in modo esponenziale con la quota; verso il sole è più chiara. A ogni modifica dal
  pannello sole, cielo e foschia cambiano subito (il colore dell'orizzonte si calcola in JavaScript con le
  stesse formule dello shader, senza rileggere pixel dalla scheda grafica); la mappa ambiente si rigenera al
  massimo ogni 120 ms.
- **Ortofoto ad alta risoluzione** (`src/ortho.ts`): tre finestre di 8×8 tile WMTS (50, 25 e 10 cm/px) seguono la
  camera, spostate in avanti nella direzione di vista. Ogni finestra è una texture a indirizzamento toroidale:
  muovendosi si caricano solo i tile nuovi, copiati direttamente nella texture. Un livello si attiva solo sotto
  una certa altezza dal suolo. Terreno, tetti e alberi leggono la stessa ortofoto per coordinata LV95.
- **Edifici** (`src/buildingLod.ts`): i tetti prendono il colore dalla foto aerea. I muri hanno un intonaco scelto
  per edificio, con grana, colature sotto la gronda e zoccolo; i palazzi hanno anche il bugnato al piano terra e
  le fasce di pietra. Le finestre hanno una profondità che non sta nella geometria: lo shader segue lo sguardo dal
  muro fino al serramento incassato, poi alla tenda e alla stanza, e calcola l'ombra che davanzali, cimase,
  cornicioni e persiane fanno sul muro. In lontananza tutto sfuma nel colore medio della facciata.
- **Griglia delle finestre** (`src/walls.ts`): per i tile entro 480 m il codice ritrova i muri (triangoli verticali
  dello stesso edificio sullo stesso piano), appoggia il pianterreno al terreno (i muri di swissBUILDINGS3D scendono
  circa 3 m più giù) e centra le finestre sulla larghezza. Una cella si usa solo se sta tutta dentro il muro e se
  davanti c'è spazio: i muri in comune con la casa accanto restano ciechi. Il risultato va allo shader in due
  attributi per vertice. Che cosa c'è in una cella (finestra, balcone, vetrina, portone) lo decidono regole fatte
  di soli numeri interi, uguali nello shader e nel codice. Un tile per frame, circa 8 ms ciascuno.
  Chiese, cappelle, torri, mura, serbatoi e tettoie, che swisstopo distingue dalle case (`OBJEKTART`), restano
  d'intonaco; così anche le ali di un castello, cioè le «case» che hanno una torre e delle mura entro 50 m.
- **Facciate da vicino** (`src/facade.ts`): sulle stesse celle, vicino alla camera, si posa quello che dal muro
  sporge: cornici e davanzali, persiane, balconi in pietra o moderni, portoni, vetrine con le tende da sole,
  cassette di fiori, cornicioni, marcapiani, pluviali e comignoli. Sono modelli fatti in Blender (vedi «Modelli
  fatti in Blender»), ripetuti con `InstancedMesh`. I balconi si vedono entro 130 m, i comignoli entro 156 m, le
  persiane entro 104 m, le cornici delle finestre entro 78 m (80, 96, 64 e 48 m su smartphone e tablet); nel
  riflesso del lago non entrano. In centro a Lugano sono circa 26 000 elementi pronti, da 0.6 a 1 ms
  in più per frame su un M4 Pro. Per confrontare, dalla console in sviluppo: `app.facades.enabled = false`.
- **Ortofoto sugli edifici** (`src/wallTint.ts`, sperimentale): l'ortofoto non è rettificata sugli edifici, quindi
  un punto a quota h è disegnato spostato in direzione opposta alla linea di volo (a Lugano le linee vanno da est
  a ovest e lo spostamento arriva a circa 0.2 m per metro di quota). Per i tile di edifici entro 700 m si scaricano
  i tile WMTS a 25 cm/px che li coprono (circa 20 kB l'uno, gli stessi dell'ortofoto ravvicinata) e si stima lo
  spostamento allineando i bordi dei tetti del modello a quelli della foto. Dove si uniscono due strisce di volo
  lo spostamento cambia verso da un edificio all'altro: ogni edificio sceglie tra i due spostamenti trovati nel
  tile quello che allinea meglio i suoi bordi, e nessuno se non ci guadagna rispetto a restare dov'è. Da lì:
  - i tetti leggono la foto nel punto in cui la foto li ha disegnati, invece che qualche metro più in là;
  - sulle facciate rivolte verso la linea di volo la foto mostra una striscia di muro, dentro l'impronta
    dell'edificio: dove è larga almeno 2 m se ne legge il colore e l'edificio con abbastanza letture lo usa per
    tutti i muri, gli altri tengono l'intonaco casuale;
  - sul terreno la foto mostra ancora il tetto, spostato: lo copre una lastra posata sul terreno (i triangoli del
    tetto, portati dove la foto li disegna) con il colore del suolo letto attorno all'edificio. Si vede accanto
    agli edifici alti e sotto i tetti che sporgono dai muri, come i portici; il resto sta dentro i muri.

  Vale solo sui tile completi e sfuma tra 420 e 620 m, prima che a 700 m subentri il fondale. Il calcolo
  occupa qualche decina di ms per tile, un tile alla volta e a fette di pochi ms. La lastra ha un colore
  solo per edificio e non segue i gradini del terreno più piccoli di qualche metro. Per confrontare, dalla console in sviluppo:
  `app.buildingLod.wallTint.value = 0`.
- **Alberi** (`src/trees.ts`): del tileset swisstopo si tengono solo posizione e altezza di ogni albero, lette
  dal fondale. Le chiome sono masse a bozzi con tre livelli di dettaglio, colorate con l'ortofoto nel punto in
  cui sta l'albero: dall'alto il bosco resta quello della foto, di lato acquista volume e ombre. Entro 700 m
  dalle masse escono ciuffi di foglie (quadrati con una texture ritagliata, generata all'avvio) che rompono il
  profilo; il bordo resta morbido grazie all'MSAA. Entro 130 m l'albero è quello modellato in Blender: tronco
  un po' storto con quattro rami, sei masse di fogliame e 110 ciuffi (836 triangoli); se il file non arriva
  restano gli alberi generati. Il tronco ha striature verticali e si scurisce verso il terreno.
  Si vedono fino a 2.2 km, e niente compare di colpo. Verso la fine della portata ogni albero cala nel
  terreno, e ognuno ha una portata un po' diversa: il bosco lontano si dirada invece di finire su una linea.
  Il livello di dettaglio lo sceglie lo shader albero per albero, dalla sua distanza: prima compare il
  livello nuovo, a poco a poco, poi se ne va il vecchio. Gli alberi stanno in zolle di 250 m, una chiamata
  di disegno per livello.
  Degli alberi costano i vertici: da Lugano centro sono 50 mila alberi, dodici volte quelli che il tileset
  caricava prima. Le geometrie generate sono indicizzate (12 vertici per l'albero lontano invece di 60, 126
  invece di 384 per quello medio), l'albero di Blender si disegna a riquadri di 62 m invece che a zolle,
  così passano dallo shader solo gli alberi davvero vicini, e il livello lontano è opaco, senza ritaglio.
- **Resa finale** (`src/post.ts`): in Qualità e Bilanciato la scena è disegnata in HDR con MSAA, poi alone leggero sui
  riflessi del sole e tone mapping ACES, sommati nell'ultimo passaggio. Il buffer con MSAA si scrive una
  volta sola: l'`EffectComposer` di three.js ci tornava sopra per aggiungere l'alone, e su una scheda grafica
  che lavora a riquadri (Apple, telefoni) riaprire un buffer multicampione vuol dire ricaricarlo per intero.
  In Prestazioni il filtro FXAA lavora sui colori sRGB dopo ACES. I buffer di MSAA 4× e di
  FXAA sono preparati durante il caricamento per evitare allocazioni al primo cambio; quello
  di MSAA 2× serve solo a Bilanciato e si crea quando lo si sceglie.
  Il riflesso del lago si disegna prima della scena. L'alone parte da metà della
  risoluzione CSS e manca dove non c'è il supporto HDR. Il buffer di profondità è quello standard (piano
  vicino a 30 cm): quello logaritmico impedisce alla GPU di scartare in anticipo i pixel nascosti. Per questo
  il fondale del lago, che sta 25 cm sotto l'acqua, nel modello è abbassato di 40 m.
- **Ordine di disegno**: edifici vicini, alberi, fondale, lago, terreno, cielo. Ogni pixel coperto da un
  edificio o da un albero risparmia lo shader del terreno, e quello del cielo, con le nuvole, si esegue solo
  dove il cielo si vede. Le finestre ad alta risoluzione dell'ortofoto si leggono solo dentro il loro
  riquadro, e l'ombra solo sulle superfici che guardano il sole.
- **Risoluzione adattiva** (`src/resolution.ts`): buona parte della scena costa per pixel. Se la scheda
  grafica non tiene 55 frame al secondo si disegnano meno pixel per punto dello schermo, a scatti di un quarto
  (da 2 fino a 1 su uno schermo Retina), e si risale quando c'è margine. Su uno schermo più veloce di 60 Hz
  non si toglie nitidezza per andare oltre. Uno scatto in giù che toglie meno dell'8 % del tempo per frame si
  annulla, e per un po' non si riprova: vuol dire che il limite non sono i pixel. Sull'M4 Pro della tabella
  qui sotto ogni scatto rende il 4–5 %, quindi la densità resta piena, e così sul Pixel 10 Pro, dove pesa
  la geometria; dove a pesare sono i pixel (schede integrate) scende. Il margine per risalire si legge dal tempo della scheda grafica dove il
  browser lo dà (`EXT_disjoint_timer_query_webgl2`), altrimenti si prova. Per fermarla, dalla console in
  sviluppo: `app.resolution.lock(2)`; `app.resolution.lock()` la riprende.

  Su un M4 Pro, finestra di 1600 × 1000 punti a densità 2 (6.4 milioni di pixel), da Lugano centro:

  | | Prima del fondale | Ora |
  | --- | --- | --- |
  | A camera ferma | 42 fps | 78 fps |
  | Ruotando | 36 fps | 61 fps |
  | Codice per frame, ruotando | 9.2 ms | 3.0 ms |
  | Chiamate di disegno, ruotando | 1326 | 855 |
  | Triangoli per frame, ruotando | 7.6 milioni | 5.5 milioni, con dodici volte più alberi |
  | Scena completa dopo il caricamento | 3.1 s, riempiendosi a vista | 1.6–2 s, già completa |

## Benchmark automatico

Dopo aver preparato i dati di Lugano, esegui `pnpm benchmark`. Lo script avvia Vite su localhost
e Chrome headless tramite Playwright. Usa Chrome installato sul computer, oppure il percorso
dell'eseguibile indicato in `CHROME`. Servono WebGL 2 e la rete per i dati swisstopo in streaming.
Controlla la GPU stampata all'avvio prima di confrontare due macchine.

- **Teletrasporto**. Cinque salti tra Brè, San Salvatore e Lungolago. Dopo 45 frame per tappa si
  contano le istanze residenti e le mesh di alberi la cui sfera dista oltre 3,2 km dalla camera.
  I piccoli file compressi delle celle rimangono in cache. Le istanze lontane vengono liberate
  anche quando un salto supera in un colpo la fascia di rilascio.
- **Percorsi**. Rotazione in centro e nel bosco, volo di 600 m, spostamento di 16 m ad altezza
  pedone, vista verso il pendio e camera ferma. Le posizioni sono assegnate per frame senza
  simulare i tasti o le collisioni. Finestra 1600 × 1000 a densità 2 bloccata.
- **Confronto**. Dopo il riscaldamento, 120 frame per prova con culling spento e acceso,
  poi in ordine inverso. Si possono aumentare i campioni con `FRAMES=240 ROUNDS=4 pnpm benchmark`.
  I tempi includono lo streaming ancora in corso. Confronta più passaggi e il 95° percentile
  dei tempi per frame (ms), specialmente se gli FPS variano poco.
- **Verifica visiva**. Alla fine del riscaldamento di ogni percorso si ridisegna due volte la
  stessa scena senza avanzare il tempo. Si confrontano i pixel del canvas e si contano le chiamate
  e i triangoli risparmiati in quella vista. La lettura dei pixel è fuori dalle misure di velocità.

Il file `.cache/benchmark-<timestamp>.json` contiene i campioni, i tempi di avvio, i contatori
di Three.js, le prove sui pixel e gli errori. `cpu` è il tempo nel ciclo JS incluse eventuali attese
del driver, `gpuEMA` la media mobile del timer GPU a fine prova se disponibile. I contatori di
geometrie e texture indicano quantità, senza stimare i byte di memoria video. Lo script esce con
errore per pixel diversi, alberi mancanti o rimasti oltre soglia, errori della pagina o download
falliti. Le richieste annullate dal browser sono escluse.

### Cambi di profilo

`pnpm benchmark:transitions` usa i profili dell'app. Gli altri benchmark usano la vista
di riferimento in sviluppo (`?benchmark`, MSAA 4× e ombre originali) per conservare
il confronto con le misure precedenti.

Il test delle transizioni misura sul Brè e in centro 18 cambi manuali a scena in movimento
per posizione. Confronta i primi quattro frame di ogni cambio con i 28 successivi a
densità fissa. Verifica anche la modalità automatica con tempi simulati in quattro casi:
una scena pesante con pause brevi e lunghe, una scena che si alleggerisce, uno schermo
fermo a 30 fps e una serie di scatti di caricamento. In una prova separata confronta i pixel
dell'intero canvas a tempo fermo e quelli di una zona di 768 × 512 pixel durante
una rotazione lenta. I campioni restano in `.cache/transitions-<timestamp>.json`.
Una variazione dell'antialiasing può essere visibile anche in assenza di lampi o scatti.

### Costo dei singoli componenti

`pnpm benchmark:components` ruota la camera di 60° sul Brè, guardando un pendio, dal
Lungolago e a livello strada. In ogni posizione ci sono due giri di riscaldamento, poi
si cambia una sola impostazione alla volta. Ogni prova scarta i primi 16 frame e ne misura
48. Il secondo giro inverte l'ordine. `FRAMES` e `ROUNDS` permettono di estendere la prova.

La tabella confronta ogni variante con la media dei tempi delle due scene complete
che delimitano il suo gruppo (al massimo quattro varianti). Un valore positivo in
`msRisparmiati` indica un frame più veloce. `giriMigliori` conta i giri in cui il guadagno
si ripete. I dati per frame sono in `.cache/components-<timestamp>.json`.

- `alberi`, `vicini`, `medi` e `lontani` escludono il disegno dei rispettivi livelli, ombre
  incluse. Gli aggiornamenti CPU e i download restano attivi. Le fasce sfumano intorno
  a 130 e 700 m, con portata massima di 2,2 km.
- `ombre-alberi` e `ombre-medi` escludono solo i relativi proiettori di ombre. `cascate`
  congela la generazione di tutte le mappe d'ombra. `riflesso` congela l'immagine del lago.
  In entrambi i casi la lettura delle texture negli shader rimane attiva.
- `facciate` esclude gli elementi modellati, lasciando le finestre procedurali. `terreno`
  nasconde il terreno e la sua copia per le ombre. `MSAA` usa il buffer HDR senza
  multicampionamento. `bloom` toglie l'alone lasciando la conversione finale dei colori.
- `vicini-90m` e `medi-400m` accorciano una singola fascia, conservando gli alberi alle
  distanze successive con la geometria semplificata.

`pnpm benchmark:trees` approfondisce Brè e pendio. `fasce-mobile` applica insieme le due
distanze del telefono sul desktop. Le prove `filtra-*` compattano le istanze prima di
disegnarle, omettendo quelle che lo shader ridurrebbe a un punto. Una lettura del canvas
per posizione confronta la scena completa con tutti i livelli filtrati. Il filtro è preparato
una volta fuori misura e la camera ruota sul posto. Il costo di ricreare e trasferire i buffer
durante uno spostamento resta da misurare. Risultati in `.cache/trees-<timestamp>.json`.

Le prove sono diagnostiche. I guadagni non si sommano, perché cambiano anche la
copertura dei pixel e le ombre. Per esempio, togliere il terreno può esporre più cielo.

### Antialiasing e ombre degli alberi

`pnpm benchmark:quality` esegue il confronto su Brè, pendio, Lungolago e Palazzo Civico
dal lago. Usa Chrome con GPU, HDR e MSAA 4×. Apri `index.html` nella cartella
`.cache/quality-<timestamp>/` per confrontare le immagini originali affiancate con un
divisore mobile. Mantieni i PNG nella stessa cartella. Il file `results.json` contiene
i tempi, i contatori e le differenze per inquadratura. Le prove sono isolate nella
sessione Playwright e lasciano invariata la configurazione dell'app.

- **Antialiasing**. MSAA 4× è il riferimento. Si provano MSAA 2× se supportato da colore e
  profondità, nessun filtro, SMAA in HDR lineare prima dell'uscita e FXAA sul colore sRGB
  dopo ACES. Tutti conservano l'alone. Il campo `actual` riporta i campioni effettivi
  del framebuffer della scena, letti durante la cattura.
- **Ombre**. Per ogni gruppo di alberi si possono riusare le stesse trasformazioni con
  geometrie dedicate alle sole mappe d'ombra. Per il livello intermedio la chioma è
  una massa, per il vicino sono cinque, sempre con il tronco. Si provano prima le sole
  ombre intermedie, poi anche le vicine. Gli alberi lontani sono già esclusi dalle ombre.
  Il test ruota la camera sul posto e prepara le istanze prima delle misure.
- **Controlli**. La cattura avviene fuori misura, senza avanzare il tempo o la camera,
  aggiornando tutte le cascate. Il test ripete il riferimento alla fine e segnala
  un errore se cambia un solo pixel. La tabella conta i pixel che differiscono di almeno
  10 su 255 in almeno un canale RGB. Le immagini fisse non misurano lo sfarfallio
  in movimento. Per gli FPS si alternano blocchi di tre varianti e riferimenti, in
  ordine inverso al secondo giro. Aumenta `FRAMES` e `ROUNDS` per prove più lunghe.

### Esperimento di occlusion culling

In sviluppo aggiungi `?occlusion=1` all'indirizzo oppure usa `app.occlusion.enabled = true`
nella console. L'esperimento è escluso dalla build di produzione. In `src/occlusion.ts` i minimi
dei bordi del terreno comuni a tutti i livelli di dettaglio formano un profilo per direzione e
distanza. Si scartano dal passaggio principale i gruppi di alberi, le mesh del terreno e gli
edifici del fondale interamente sotto un profilo più vicino. Il riflesso viene disegnato prima e le
camere delle ombre vedono anche gli oggetti scartati. `hidden` include le mesh fuori inquadratura,
quindi per valutare il lavoro realmente evitato usa `savedCalls` e `savedTriangles` nei controlli
a parità di scena.

## Modelli fatti in Blender

L'albero vicino e gli elementi di facciata stanno in `src/models/`: `albero.glb` e `facciata.glb`, con sedici
elementi (finestre semplici e con la cimasa, porta-finestra, tre tipi di persiane, due balconi, portone, vetrina,
tenda da sole, cassetta di fiori, cornicione, marcapiano, pluviale, comignolo). Li genera
`scripts/blender/modelli.py`: pochi triangoli (da 14 a 400 per elemento), niente texture, il colore e l'occlusione
ambientale nei vertici. L'alfa del colore dice quali parti prendono il colore dell'istanza (persiane, tende, insegne).

```bash
blender -b -P scripts/blender/modelli.py   # ricostruisce i modelli ed esporta i due file
```

Lo stesso script si può eseguire in un Blender aperto, anche dal server MCP di Blender: `build()` crea la
scena «Ceresio» con i modelli e due edifici di prova su cui guardarli, `export()` scrive i file (con
`export('facciata.glb')` uno solo). Il materiale dell'anteprima nasconde il retro delle facce come fa l'app: una
faccia girata al contrario si vede già in Blender. Le misure della cella e dell'apertura in cima allo script
devono restare uguali a `FACADE` in `src/walls.ts`: l'origine degli elementi di una cella è il centro della
finestra disegnata dallo shader.

Le skill per three.js in `.claude/skills/` (`npx skills add cloudai-x/threejs-skills`, versione registrata in
`skills-lock.json`) servono a chi lavora al progetto con un agente: prestazioni, materiali, caricamento,
compressione dei modelli.

## Percorso disegnato

`P` porta la camera sopra l'intera area. Ogni clic aggiunge un punto sul terreno (Backspace toglie
l'ultimo, Canc svuota, WASD sposta la vista, rotella zoom). I pulsanti nel pannello in alto, o i tasti
`1` `2` `3` (`T` passa alla successiva), scelgono la modalità: **a piedi** (1.7 m dal suolo, 5 km/h),
**drone** (80 m, 60 km/h) o **volo alto** (300 m, 180 km/h). `−` e `+` regolano la velocità già prima di
partire; cambiando modalità torna quella tipica. `Invio` parte. Durante la corsa: Spazio pausa, `−` `+` o rotella velocità,
trascinare per guardarsi intorno (lo sguardo poi rientra), WASD o Esc per tornare al controllo libero.
I punti diventano una curva Catmull-Rom percorsa a velocità costante; la quota segue terreno e tetti.
L'ultimo percorso resta salvato nel browser, con modalità e velocità.

## Modello caricato dal browser

Un file `.glb` (per esempio un personaggio) si trascina sulla pagina o si sceglie con `O`; sul touch dalla voce
«Carica un modello .glb» del menu ☰. Il file viene letto in memoria dal browser: non entra nei dati del progetto
e al ricaricamento della pagina va scelto di nuovo. Un secondo file sostituisce il primo.

Il modello resta com'è, in metri e senza scala, e viene girato verso la camera. Trascinato sulla pagina va nel
punto in cui si lascia il file: mentre lo si trascina un anello a terra con una freccia segue il puntatore e
mostra dove finirà. Scelto con `O` va al centro dello schermo. `J` lo riporta nel punto guardato; tenendo premuto
`J` segue lo sguardo, con il mirino al centro, e resta dove si rilascia il tasto. L'anello e la freccia restano
qualche secondo sul modello appena posato, sopra a terreno ed edifici e grandi uguali a ogni distanza, così lo
si ritrova anche quando è lontano o dietro una casa.

Il punto è la prima cosa che si vede lungo lo sguardo, edifici compresi: sul terreno il modello va proprio lì,
su un tetto solo se il tetto si vede da sopra, davanti a un muro ai suoi piedi e non sul tetto dell'edificio.
Se lo sguardo non incontra nulla (l'orizzonte, il cielo) va sotto la fine del raggio: a una trentina di metri
quando si è a piedi, più lontano dall'alto o con un modello grande. Il messaggio dice a che distanza è finito e
su cosa poggia.

Riceve luce, ombre e foschia come terreno ed edifici e proietta la sua ombra. Se il file contiene
animazioni parte la prima; `K` passa alla successiva. Sono letti anche i file compressi con Draco o meshopt;
non le texture KTX2 e non i `.gltf` con file esterni. Il codice è in `src/model.ts`; il decoder meshopt
arriva solo al primo modello, non all'avvio.

### Personaggio in abito con braccia indipendenti

Carica `models/man-in-suit-braccia.glb` con `O`. Parte **Respira**. Con `K` passi a **Cammina**,
**Balla**, **Saluta**, **Canta** e **CantaBalla**. Nel saluto si alza la mano destra.
La giacca e le due braccia sono tre mesh distinte sullo stesso scheletro. Ogni mano segue il proprio
avambraccio. Le dita hanno una posa fissa.

Il file modificabile è `models/man-in-suit-braccia.blend`. Per rigenerare entrambi i file dall’originale
con Blender 5.3 esegui dalla radice del progetto

```bash
blender -b --factory-startup --disable-autoexec models/man-in-suit-animato.blend --python-exit-code 1 -P scripts/blender/braccia.py
```

Lo script usa le misure e le azioni di questo specifico personaggio. Ricostruisce le parti fuse,
mantiene il controllo dei piedi e salva il file Blender prima di ottimizzare il GLB per il browser.
Il GLB usa meshopt e WebP, con colore a 4096 px, normali a 2048 px e occlusione, rugosità e
metallicità a 1024 px. I file nella cartella `models` restano locali e vengono caricati su richiesta.

## Animare una persona

Un personaggio generato da una foto è di solito una mesh ferma, senza scheletro: caricato così resta in posa.
`scripts/anima-modello.mjs` gli aggiunge ossa e animazioni e scrive un nuovo `.glb` da trascinare nell'app:

```bash
pnpm anima ~/Downloads/persona.glb --cammina --balla
```

| Opzione | Animazione |
| --- | --- |
| `--cammina` | camminata sul posto |
| `--balla` | molleggio sulle ginocchia, anche e busto a tempo |
| `--saluta` | inchino di saluto |
| `--canta` | testa alta che ondeggia, petto che respira |
| `--canta-e-balla` | corpo del ballo, testa e petto del canto |
| `--tutte` | tutte e cinque (vale anche senza nessuna scelta) |

Le clip finiscono nel file nell'ordine scritto: la prima parte da sola nell'app, `K` passa alla successiva.
Senza `-o` il risultato è `<nome>-animato.glb` accanto all'originale, che non viene toccato; `--sovrascrivi`
scrive sul file di partenza. `--davanti +z` o `-z` dice da che parte guarda la persona quando le punte dei
piedi non bastano a capirlo.

Lo script non usa altri programmi. Taglia la mesh a fette orizzontali e ne ricava le quote: il cavallo è dove
le due gambe diventano un pezzo solo, il collo è la fetta più stretta sotto la testa, il resto segue le
proporzioni del corpo. Lo scheletro ha dieci ossa: bacino, schiena, petto, testa e tre per gamba. Il peso di
ogni vertice dipende quasi solo dalla quota, così giacca, braccia e mani seguono il busto senza strappi.

Limiti: la persona deve essere in piedi, con l'asse y verso l'alto e le gambe separate. Le braccia non hanno
ossa proprie, quindi non c'è una mano che saluta: per quella serve un modello con le braccia staccate dal corpo
e uno scheletro vero. La bocca non si muove. Non legge i file compressi (Draco, meshopt) né quelli che hanno
già uno scheletro.
