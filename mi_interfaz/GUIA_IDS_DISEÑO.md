# Guía rápida de IDs — rediseña libremente, no renombres IDs

> Contrato: `dsp-taramps.js` busca estos `id` exactos. Puedes mover elementos,
> cambiar clases/estructura/etiquetas y rehacer `estilos.css` a tu gusto
> mientras los `id` sigan existiendo. Los textos visibles pueden cambiar.

## Conexión
| id | Qué es |
|---|---|
| `sw-mock` | Checkbox "Modo Simulador" (Taramps Virtual, sin hardware) |
| `chk-wide-scan` | Checkbox "Escaneo amplio" (`acceptAllDevices`) por si Chrome no ve el anuncio `0x2055` |
| `input-password` | Clave del DSP, 4 caracteres `0-9/A-Z` (default `1234`) |
| `btn-connect` | Conectar BLE + login + sync solo-lectura |
| `btn-login` | Reintentar login si la clave falló (aparece tras conectar) |
| `btn-disconnect` | Desconectar |
| `status-pill` / `status-text` | Pastilla de estado (clases `ok`/`warn`/`err` cambian el color) |

## Pantalla OLED
| id | Qué es |
|---|---|
| `oled-volt` | Voltímetro (trama `005`) |
| `oled-product` | Nombre del producto (`002` / login `000`) |
| `oled-firmware` | Firmware (últimos 4 caracteres de la respuesta `000`) |
| `led-clip-in`, `led-clip-1` … `led-clip-4` | LEDs de clip (clase CSS `on` = encendido) |
| `btn-audio-classic` / `oled-audio-classic` | Toggle Audio Classic (`251`) + texto de estado |
| `btn-remote-out` / `oled-remote` | Toggle Remote Out (`252`) + texto de estado |

## Pestañas (botones con clase `tab-btn` y `data-tab`)
`data-tab="principal|eq|crossover|memorias"` ↔ secciones `tab-principal`, `tab-eq`, `tab-crossover`, `tab-memorias`.
Al entrar a cada pestaña el motor refresca sus lecturas (solo lectura).

## Principal / Canales (N = 1..4)
| Patrón de id | Función |
|---|---|
| `slider-master` + `value-master` | Master −80..0 dB (`080`) |
| `slider-vol-chN` + `value-vol-chN` | Volumen canal −45..+15 dB (`081`) |
| `btn-mute-chN` | Mute del canal (`100`), clase `on` = muteado |
| `sel-phase-chN` | Fase: valores `0` / `180` (`060`) |
| `sel-routing-chN` | Ruteo: valores `a` / `b` / `a+b` (`010`) |

## Ecualizador dual
| id | Función |
|---|---|
| `btn-eq-mode-7` / `btn-eq-mode-15` | Conmutar modo 7B ↔ 15B (sin escribir al DSP) |
| `eq7-panel` / `eq15-panel` | Contenedores de cada modo |
| `eq7-b0` … `eq7-b6` (+ `eq7-v0..6`) | Faders 7B: 50, 125, 315, 750, 2K, 6K, 16K (agrupan bandas `020`) |
| `eq7-mix-b0` … `eq7-mix-b6` | Etiqueta "curva mixta" (clase `hidden` si el grupo está plano) |
| `slider-eq15-b0` … `slider-eq15-b14` (+ `eq15-v0..14`) | 15 bandas individuales `020` (25 Hz…16 KHz) |
| `sel-preset-eq` | Preset EQ `220`: valores `0..11` y `255` = Custom |
| `btn-eq-flat` | Pone las 15 bandas a 0 dB |

EQ paramétrico: entrada `slider-eq-in-gain`, `num-eq-in-freq`, `slider-eq-in-q`
(+ `value-eq-in-gain`, `value-eq-in-q`); salida `sel-eq-out-ch` (canal 0..3),
`num-eq-out-freq`, `slider-eq-out-gain`, `slider-eq-out-q` (+ valores).

## Crossover / Delay / Limiter
| id | Función |
|---|---|
| `[data-xch="0..3"]` | Botones CH1..CH4 (canal activo de esta pestaña) |
| `slider-hpf-freq` + `num-hpf-freq` | HPF Hz 10..22000 (`040`) |
| `sel-hpf-filter` | Tipo/pendiente HPF (`042`), entero exacto |
| `slider-lpf-freq` + `num-lpf-freq` | LPF Hz (`041`) |
| `sel-lpf-filter` | Tipo/pendiente LPF (`043`) |
| `slider-delay` + `value-delay` + `value-delay-cm` | Alineamiento ms (`050`) y conversión cm aprox. |
| `sel-limiter-auto` | Limiter Auto (`070`): `0` manual / `1` auto |
| `slider-limiter-threshold` (+valor) | Threshold (`071`) |
| `slider-limiter-attack` (+valor) | Attack (`072`) |
| `num-limiter-release` | Release (`073`) |

Generador/sweep: `slider-gen-gain`, `num-gen-freq`, `sw-gen-on`,
`num-sweep-freq-i`, `num-sweep-freq-f`, `slider-sweep-gain`, `num-sweep-velocity`
(+ `value-gen-gain`, `value-sweep-gain`).

## Memorias & consola
| Patrón | Función |
|---|---|
| `mem-name-1..3` | Nombre guardado en el DSP (`233`/`232`/`231`) |
| `mem-input-1..3` | Texto para renombrar |
| `btn-mem-load-1..3` | Cargar memoria (`240`, slot DSP 0..2) |
| `btn-mem-save-1..3` | Guardar en memoria (`241`) |
| `btn-mem-setname-1..3` | Enviar nombre (`231/232/233`) |
| `btn-factory-reset` | Reset de fábrica (`242`) — pide confirmación |
| `console-log` / `btn-console-clear` | Monitor TX/RX en vivo / limpiar |

## Dónde tocar qué
- **Colores/fuentes/espaciado:** solo `estilos.css`, variables `:root` arriba de todo.
- **Etiquetas de tipo de filtro (042/043):** arreglo `FILTER_TYPE_LABELS` al inicio de `dsp-taramps.js`
  (índice = entero que se envía; la app original no trae nombres, son editables).
- **Frecuencias EQ15 / grupos 7B:** `EQ15_FREQS` y `EQ7_GROUPS` en `dsp-taramps.js` (cabecera).
- **Nunca:** renombrar `id`, ni tocar las clases de transporte/protocolo si no sabes lo que haces.
  Para scripts propios en consola: `window.TarampsDSP` expone cliente, transportes y utilidades.
