# Resultados de modelos abliterados en GAMESTATION

El [cuadro de puntajes por variante y tarea](local-models-scorecard.md) reúne
los casos medidos, los usos candidatos y las referencias a los artefactos.
El [análisis de Intelligence Index y especialización](local-models-intelligence-index-and-adapters.md)
documenta el índice externo y las técnicas de adaptación en inferencia.

## Actualización del 2 de enero de 2027

- Streaming caliente en RTX 4090, seis prompts idénticos por variante:
  Glimmer INT4 registró 98,47 ms al primer texto, 46,83 tok/s y 14.882 MiB
  incrementales. Qwen4 IQ2_XS registró 138,83 ms, 125,13 tok/s y 12.276 MiB.
  El resultado por prompt está en
  `.diagnostics/glimmer15/analysis/warm-ttft-20270101/result.json`.
- Coexistencia Glimmer INT4 + Nemotron 3.5 ASR confirmada a 8K y 32K.
  La corrida reusó los pesos existentes y ejecutó un caso de recuperación
  exacta por contexto, con 53/53 capas CUDA. El ASR procesó el mismo WAV
  sintético de 256,5 s en las tres fases y conservó las tres frases de control.
  El tiempo de worker ASR fue 7,09 s en solitario, 9,94 s a 8K y 17,12 s a 32K.
  Glimmer pasó de 3,17 a 3,96 s con 7.414 tokens de entrada y de 10,30 a
  11,20 s con 31.999 tokens. Los picos totales fueron 17.925/18.261 MiB de
  VRAM y 37.831/37.821 MiB de RAM. Al cerrar ambos ensayos quedaron 1.635 MiB
  de VRAM en uso y Model Host respondió ready. Es un chequeo funcional de
  recuperación a contexto largo y contención, con un caso por condición.
  Recibo y telemetría en `.diagnostics/glimmer15/coexistence/`.
- La pantalla de selección muestra las métricas de Speed y Precision solo
  cuando la revisión preparada coincide con la revisión medida. Los otros
  candidatos se conservan en el cuadro de puntajes.
- Processing y los perfiles se publicaron en `main` remoto, commit
  `f06b122ef8f9c2f134bf3ae28d98b3d1c88bd11f`, con CI aprobado. El servicio
  habitual sigue en 0.6.4 durante el benchmark. La activación de 0.6.5
  requiere la siguiente ventana de operación y un chequeo desde Next.
  [PR #222](https://github.com/sgeraldes/hidock-next-2/pull/222).
- Gemma 4 12B Heretic, Inkling 2 Mini y Nemotron Bolt completaron el control
  ASR a solas. A 8K y 32K, el runner anterior rehusó cargar los modelos
  ante la primera muestra fuera de los umbrales de GPU/RAM. Los recibos se
  conservaron en `finalists/<modelo>/attempt-1`. El runner actualizado
  mantiene los umbrales y espera hasta 30 segundos por tres muestras
  consecutivas dentro de ellos. Qwen4 IQ2_XS está preparado con ambos
  fragmentos del GGUF existentes, verificación de cada huella y colocación
  explícita de 33 capas solicitadas para reservar margen a ASR.
- Qwen4 IQ2_XS completó 8K y 32K con 33/42 capas CUDA verificadas y recuperación
  exacta en ambos contextos. El ASR tardó 6,981 s solo, 8,731 s a 8K y 11,479 s
  a 32K, con 3/3 frases de control por fase. El LLM solo/conjunto tardó
  4,328/4,602 s con 7.420 tokens y 11,835/15,175 s con 31.985 tokens.
  El solapamiento medido duró 4,602 s y 11,401 s. Los picos totales fueron
  13.358/13.868 MiB de VRAM y 35.337/35.384 MiB de RAM. Recibo en
  `.diagnostics/glimmer15/coexistence/finalists/qwen4-iq2xs/result.json`.
  Con estas configuraciones, Qwen4 dejó más margen a ASR a 32K y Glimmer
  terminó antes la respuesta del LLM. La comparación incluye colocaciones
  distintas y un caso de recuperación por contexto.
- Gemma 4 12B Heretic completó el reintento con 49/49 capas CUDA y
  recuperación exacta. ASR solo: 6,930 s. A 8K y 32K: 10,173/13,951 s.
  El LLM solo/conjunto tardó 3,561/4,377 s con 7.413 tokens y
  7,280/8,222 s con 31.989 tokens. Picos de VRAM total 11.412/11.820 MiB
  y RAM total 31.410/31.780 MiB. Su pico queda por debajo de Glimmer, Qwen4 e Inkling. Los requisitos
  de ejecución en otras GPU siguen siendo proyecciones.

- Inkling 2 Mini IQ4_NL completó ambos contextos con 46/49 capas CUDA.
  ASR solo: 7,051 s. Con el LLM: 10,097 s a 8K y 12,901 s a 32K.
  El LLM solo/conjunto tardó 4,987/7,080 s con 7.424 tokens y
  15,502/19,692 s con 31.991 tokens. El solapamiento efectivo fue
  7,080/12,790 s. Picos totales de VRAM 19.258/19.971 MiB y RAM
  40.559/40.487 MiB. Recuperación exacta y 3/3 frases de control en
  cada fase. Recibo en `.diagnostics/glimmer15/coexistence/finalists/inkling2-iq4nl/result.json`.

- Nemotron Bolt E4B Q4_K_M completó 8K y 32K con 43/43 capas CUDA.
  ASR solo: 7,045 s. Con el LLM: 7,170 s a 8K y 9,108 s a 32K.
  El LLM solo/conjunto tardó 0,561/0,459 s con 7.413 tokens y
  2,415/3,415 s con 31.989 tokens. El solapamiento efectivo fue
  0,459/3,415 s. Picos totales de VRAM 6.824/7.232 MiB y RAM
  27.305/26.939 MiB. Recibo en
  `.diagnostics/glimmer15/coexistence/finalists/nemotron-bolt-q4km/result.json`.

En este control, Bolt deja el mayor margen para el ASR. Su intervalo efectivo
de concurrencia también es el más corto. La prueba mide recuperación de una
clave y validación de tres frases, con una corrida por condición. No permite
extrapolar al WER de una reunión o a generación larga que mantenga la GPU
ocupada. Inkling conserva su candidatura para OCR interactivo. Para tareas de
texto, usar los resultados de calidad por tarea antes de elegir por consumo.

Resultados actualizados al 21 dic. 2026, 02:27 UTC. Nueve variantes verificadas por SHA-256. La primera ronda de velocidad se ejecutó el 20 dic. de 04:28 a 04:57 UTC. Ocho mediciones de velocidad provienen de esa ronda y Qwen3.6 aporta su repetición con colocación explícita. RTX 4090, llama.cpp b13489, tres repeticiones de pp512 y tg128. Los resultados de calidad de la primera ronda usaron un servidor con contexto 2048. Los resultados públicos corresponden a la ronda posterior.

### Selección inicial por tarea y hardware

| Tarea | Primera opción según la evidencia | Qué decide el siguiente nivel |
|---|---|---|
| Traducción ES↔EN | Glimmer INT4 por calidad general en FLORES. Qwen4 IQ2_XS para traducción breve de Next con menor p95 y preservación de los 40 literales. | Elegir Bolt si el límite de latencia pesa más y la reducción de chrF++ es aceptable para el tipo de texto. |
| Herramientas | Qwen4 IQ2_XS para llamadas requeridas, 23/24. Bolt cuando el modelo también decide si debe abstenerse, 13/16 y 35/40 combinados. | Mantener validación de parámetros y permisos. Los resultados provienen de simulación BFCL. |
| Visión | Qwen4 IQ2_XS para gráficos, 16/20. Inkling 2 Mini para OCR interactivo, 13/20 y 10 aciertos antes de cinco segundos. | Extracción de campos requiere otra ruta o revisión. El grupo medido obtuvo 0/5 por variante. |
| Programación | Glimmer INT4 como referencia de predicción de ejecución, 30/30. | Selección para escribir código después de calificar soluciones generadas. Cada problema aporta ejemplos públicos con sus entradas y salidas. |
| ASR activo y texto ligero | Bolt deja el mayor margen de VRAM y tiempo de ASR en el control concurrente. | Elegir Glimmer o Qwen4 para tareas de mayor exigencia y decidir la concurrencia según la calidad requerida. |

Para un perfil de **8 GiB**, Bolt y Nanbeige 3B son los primeros candidatos
por sus picos incrementales observados. Para **12 GiB**, Gemma 4 12B aporta
una opción de visión con menor memoria. Para **16 GiB**, Qwen4 IQ2_XS entra
en el presupuesto incremental observado de texto. Para la **RTX 4090**
se midieron las nueve variantes, con colocación híbrida donde se indica.
Los tres perfiles menores son simulaciones. La siguiente ronda ajusta
capas al presupuesto y verifica doce tareas por colocación.

La tarea de captura de código se inició el 2 de enero. El ensayo de perfiles
espera su cierre mediante el Programador de tareas y verifica que no haya un
servidor de inferencia del banco activo. Después se repite el diagnóstico de
Qwen3.6 sobre casos de visión y traducción con controles de razonamiento.
El diagnóstico contrasta dos configuraciones operativas, razonamiento
deshabilitado con 768 tokens y razonamiento por defecto con 1.536.
El análisis pareado registra entrega, truncamiento, error y acierto de
visión. Para atribuir una diferencia a un solo parámetro haría falta
mantener fijo el otro. La calidad de traducción se califica con chrF++
sobre las mismas referencias.

En la tanda completa de generación de código, Qwen3.6 agotó los
2.048 tokens en los 30 intentos, con razonamiento registrado y respuesta
final vacía. El calificador registró 0/30 y ningún error de captura. Glimmer
INT4 logró 19/30 en los mismos problemas. Se preparó una repetición con los
mismos 30 problemas, 2.048 tokens y 32/41 capas CUDA, deshabilitando solo
el razonamiento. Esta repetición permite comprobar si recuperar la
respuesta final también recupera soluciones que pasen los ejemplos.
La repetición conserva un recibo separado. WORKSTATION aplica el mismo
calificador aislado una vez que confirma los 30 IDs y coteja el contexto
y las capas CUDA con la corrida de referencia.

Gemma 4 12B Heretic Q4_K_M obtuvo **0/30** con 49/49 capas CUDA.
Los 30 intentos llegaron al límite de 2.048 tokens y dejaron vacía la
respuesta final. Ningún problema tiene latencia a una solución correcta
en esta configuración. La repetición de Gemma
mantiene los 30 problemas, el presupuesto de 2.048 tokens y las 49/49
capas CUDA, y deshabilita el razonamiento. Sus resultados se guardan y
califican por separado de los de Qwen3.6.
La ampliación de candidatos reutiliza el archivo de modelos en WORKSTATION.
Nanbeige 33B Heretic Q4_K_M y K2 Horizon 32B Heretic Q4_K_M ya tienen
copias con huella verificada en ese archivo. El banco de GAMESTATION
reserva una sola copia temporal de candidato por vez y registra la
variante exacta antes de medirla. La validación del archivo acredita
la disponibilidad del peso para el ensayo.
Los tres candidatos ampliados tienen pesos archivados y verificados:
Nanbeige 33B, K2 Horizon 32B y K2 Horizon MoVA 36B. Su banco registra
por separado el microbenchmark de 512 tokens de entrada y 128 de
generación con tres repeticiones y el pase de 131 casos de texto.
La telemetría del pase de texto conserva los picos del equipo y sus
muestras, y cada caso conserva la colocación CUDA de su servidor.
En particular, Qwen4 IQ2_XS se ensaya con presupuestos incrementales de
10.240 y 14.336 MiB para representar perfiles de 12 y 16 GiB. Se comprueban
los dos fragmentos GGUF antes de la carga. La prueba pendiente verifica
por separado que la colocación entra en el presupuesto y qué calidad
conserva en los doce casos de texto.

### Reproducción del puntaje de generación de código

La tanda usa 30 problemas de AtCoder de LiveCodeBench Lite `test6`, diez
por nivel y 81 ejemplos públicos. El manifiesto activo se reconstruye con
`fixture-expand.py`. La huella del archivo `fixture-selection.json` en las
dos máquinas es
`320703109e2be1129bae72d95dc02ccdeff863d48b488abf52ac7782cb62aa66`.
El banco pide un programa Python por problema y usa 2.048 tokens de salida,
temperatura 0, semilla 19 y caché de prompt desactivada. El calificador en
WORKSTATION ejecuta cada programa en aislamiento y exige que pasen todos
los ejemplos públicos del problema. Se guardan los intentos, los resultados
por nivel y el p95 sobre las soluciones que pasan. Este puntaje mide
ejemplos públicos, con cobertura distinta de la evaluación oficial de
pruebas ocultas de LiveCodeBench. [Metodología de LiveCodeBench](https://arxiv.org/abs/2403.07974).

La comparación pareada usa los mismos IDs y exige el mismo número de
ejemplos por problema. Publica aciertos compartidos, exclusivos y fallos
de ambos. La razón mediana de latencia toma únicamente los problemas
resueltos por las dos variantes y acompaña el número de pares. Se puede
reconstruir con `compare-paired-grades.cjs` en el directorio de calificación.
Los recibos completos generan `public-generation-summary.json`, que
conserva el desglose por dificultad, los tiempos y las comparaciones
con Glimmer INT4. El cuadro preliminar refleja únicamente los puntajes
respaldados por un recibo completo.

Los límites de salida y de observación se registran por separado. Una
respuesta con `finish_reason=length` agotó el presupuesto del modelo.
Un timeout de captura agotó la espera HTTP de 120 s y cuenta como
intento sin solución verificable dentro de esa ventana. Por ejemplo,
Qwen3.8 entregó texto final en cuatro de los primeros cinco casos y
agotó la espera en el quinto. Su calidad se califica al cerrar la tanda.
Las tres primeras expiraciones quedaron confirmadas en el registro
del servidor: llama.cpp canceló cada solicitud, liberó su única ranura
y comenzó el siguiente problema. El análisis conserva los IDs que
expiraron para una comparación posterior con otra ventana, si hace falta.
La calificación principal sigue usando la misma ventana para todos.
En los primeros diez casos de Qwen3.8, las cuatro respuestas entregadas
corresponden a problemas fáciles. Las seis expiraciones ocurrieron en
los cuatro intermedios y dos difíciles de ese corte. Es un resultado
parcial de latencia por nivel y la tanda completa conserva el orden fijo.
Con los diez problemas fáciles ya completos, el calificador aislado
confirmó **10/10** y 27/27 ejemplos públicos, con p95 de 78,42 s en
ese nivel. El puntaje de los 30 problemas se publica al cerrar los
intermedios y difíciles. Recibo `qwen38-easy-preview-grades.json`.
Quedó preparada una repetición diagnóstica de hasta cuatro casos que
expiraron y dos controles con respuesta, con ventana de 240 s. Conserva
los 2.048 tokens, el contexto 8K y las 61/66 capas CUDA de la referencia.
Su resultado se reporta aparte para distinguir recuperación de entrega
del puntaje dentro de los 120 s del banco principal.

El banco guarda cada caso por ID. `audit-queue.cjs` verifica IDs duplicados,
contrasta los recibos con los casos capturados y enumera los IDs que faltan.
Si hay que reanudar una tanda detenida, la configuración retoma los IDs
pendientes y conserva los recibos de los intentos ya ejecutados.

Glimmer INT4 logró **19/30 problemas** y 53/81 ejemplos públicos. Por nivel
acertó 9/10 fáciles, 7/10 intermedios y 3/10 difíciles. Cuatro programas
fallaron al menos un ejemplo, siete respuestas agotaron la salida y no hubo
errores de captura. Entre los 19 aciertos, el p95 fue 41,75 s. El 30/30 de
predicción de ejecución figura en otra columna porque pide un resultado de
un programa dado. La evidencia de generación está en
`.diagnostics/glimmer15/analysis/livecodebench-generate/20270102-glimmer-int4-grades.json`.

Glimmer Q4_K_M logró **21/30 problemas** y 58/81 ejemplos, con 9/10
fáciles, 8/10 intermedios y 4/10 difíciles. Dos programas fallaron
ejemplos y siete respuestas se truncaron. El p95 entre aciertos fue
81,14 s. En el pareo, ambos acertaron 18 problemas, INT4 tuvo un acierto
exclusivo y Q4_K_M tuvo tres. Ambos fallaron ocho. En los 18 aciertos
compartidos, la razón mediana de latencia Q4_K_M/INT4 fue 2,17. Q4_K_M
es candidato para generación de código en segundo plano si dos aciertos
adicionales en esta muestra justifican esperar más. INT4 ofrece una
respuesta más rápida en los aciertos comunes. Las configuraciones
observadas usaron 48/53 y 53/53 capas CUDA, respectivamente. El resultado
compara las configuraciones completas, incluida la colocación.

### Auditoría reproducible de cobertura

`verify-evidence-lineup.cjs` coteja el manifiesto de nueve variantes con
los recibos de velocidad, las ventanas completas de memoria, las dos
direcciones FLORES y los 40 casos BFCL. Las cuatro categorías tienen
datos para las nueve variantes. Visión tiene 40 intentos para cada una
de siete variantes. Nanbeige 3B y Bolt figuran sin ruta de proyector
compatible. Cinco finalistas verificaron ambos contextos con ASR.
La auditoría también lista qué variantes tienen el recibo de generación
y cuáles siguen pendientes, sin imputar puntajes para las tandas en curso.

Qwen3.8 Q4_K_XL terminó con **10/30 problemas** y 27/81 ejemplos
públicos, todos los aciertos en el nivel fácil. En dificultad intermedia
hubo seis vencimientos y cuatro truncamientos. En difícil, cuatro
vencimientos y seis truncamientos. El p95 entre los diez aciertos fue
78,42 s. En los nueve problemas correctos para ambos modelos, la mediana
pareada de latencia Qwen3.8/Glimmer INT4 fue 4,83. Glimmer aportó diez
aciertos exclusivos y Qwen3.8 uno. Esto acota el uso de la configuración
actual de Qwen3.8 para generar código dentro de 120 s. La repetición
diagnóstica con una ventana mayor conserva su propio resultado.

Inkling 2 Mini IQ4_NL obtuvo **12/30 problemas** y 32/81 ejemplos.
Los 18 restantes agotaron los tokens. Acertó 9/10 fáciles, 3/10
intermedios y 0/10 difíciles. El p95 entre aciertos fue 14,41 s.
En los once aciertos comunes con Glimmer INT4, Inkling tardó 1,60×
en la mediana pareada. El p95 marginal de Inkling reúne un conjunto
de aciertos más pequeño. Glimmer mantiene el mejor balance interactivo
en el pareo y Inkling conserva su candidatura para OCR.

Nanbeige 3B Q4_K_M obtuvo **11/30 problemas** y 29/81 ejemplos.
Acertó 9/10 fáciles, 2/10 intermedios y ninguno de los difíciles.
Los 19 restantes agotaron los tokens, con 45/45 capas CUDA y sin
errores de captura. El p95 sobre los once aciertos fue 12,22 s.
Glimmer INT4 resolvió esos mismos once problemas y ocho más. La razón
mediana Nanbeige/Glimmer fue 1,01 en los aciertos comunes. Nanbeige
conserva la candidatura para texto ligero por su uso de memoria.

Nemotron Bolt E4B Q4_K_M obtuvo **8/30 problemas** y 20/81 ejemplos.
Los ocho aciertos fueron fáciles y los otros 22 agotaron los tokens.
El p95 entre aciertos fue 10,02 s. En los siete problemas que ambos
resolvieron, la mediana de la razón Bolt/Glimmer INT4 fue 1,47.
Glimmer agregó doce aciertos exclusivos y Bolt uno. Bolt conserva su
candidatura para llamadas simuladas con memoria limitada, donde obtuvo
35/40 en BFCL. La generación de código queda con Glimmer como referencia
a este corte.

Qwen4 IQ2_XS obtuvo **12/30 problemas** y 33/81 ejemplos. Resolvió
8/10 fáciles, 4/10 intermedios y 0/10 difíciles, con 16 truncamientos
y dos soluciones que fallaron ejemplos. El p95 entre aciertos fue
29,42 s. En los diez problemas que ambos resolvieron, la razón mediana
Qwen4/Glimmer INT4 fue 0,80. Glimmer agregó nueve aciertos exclusivos
y Qwen4 dos. El perfil Speed conserva la ventaja en esos diez casos y
su evidencia en herramientas y visión. Para generar código con más
probabilidad de superar los ejemplos, Glimmer INT4 conserva el mejor
balance medido. Glimmer Q4_K_M suma dos aciertos con mayor latencia.

La tanda de referencia terminó con 270 intentos calificados de nueve
variantes. Los diagnósticos con otros presupuestos mantienen
sus resultados separados.

## Estado de las decisiones

El [plan de referencia](local-agent-models-benchmark.md) distingue microbenchmark, latencia HTTP, generación de código, herramientas, visión y pruebas por perfil. La cobertura medida al corte es la siguiente.

| Requisito del plan | Cobertura comprobada y cierre pendiente |
|---|---|
| Velocidad de cómputo | Se midieron prefill de 512 y generación de 128 tokens con tres repeticiones. Faltan prefill de 2048 y cinco repeticiones comparables. El parámetro de lote 2048 del ejecutor no establece la longitud del prompt. |
| Latencia HTTP | Hay latencia total por respuesta, tiempos de prefill y generación del motor, y p50/p95 entre aciertos. La actualización del 2 de enero incorpora la medición de streaming caliente pareada de Qwen4 y Glimmer INT4. |
| Traducción, herramientas y visión | Cobertura de 60 traducciones por variante, 40 casos BFCL por variante y 20 ChartQA más 20 OCRBench v2 por variante con proyector, además de los 60 casos sintéticos de visión. Dos variantes carecen de proyector en la configuración ensayada. |
| Código | Se midieron 30 predicciones de ejecución por variante. El ejecutor de GAMESTATION y el calificador de Workstation ya tienen el mismo manifiesto de 30 problemas de generación y 81 ejemplos públicos. Se verificó que el cargador lee los 30 problemas sin incluir sus ejemplos en los prompts. El calificador aislado aceptó el manifiesto ampliado, puntuó 2/2 ejemplos del control correcto y 0/2 del incorrecto. La captura de las nueve variantes empezó el 2 de enero en GAMESTATION. WORKSTATION califica las respuestas con bubblewrap y los mismos 81 ejemplos públicos. Los resultados se incorporan al cuadro por variante al cerrar su tanda. |
| Contexto y perfiles | Hay mediciones físicas con la 4090 y proyecciones de memoria a 8K. Cinco finalistas completaron 8K y 32K con ASR concurrente en la RTX 4090. Las proyecciones 8/12/16 GiB conservan el carácter de simulación. |

| Decisión | Evidencia disponible | Evidencia que falta |
|---|---|---|
| Traducción según calidad o latencia | Glimmer INT4 lidera el chrF++ de FLORES en ambos sentidos entre las variantes completas de la tabla. Nemotron Bolt entrega 60/60 y reduce el p95 en los cuatro grupos frente a Glimmer. | Quedan el diagnóstico de Qwen3.6 y la calificación bajo presupuestos de memoria simulados. |
| Elegir visión interactiva | Qwen4 lidera ChartQA con 16/20, 14 dentro de 5 s. Inkling empata el mejor OCRBench v2 con 13/20 y lidera los aciertos en 5 s con 10. Ninguno de los siete modelos evaluados acertó la extracción de campos (0/5 por modelo). | Se comprobó la coexistencia a 8K y 32K en la 4090. Queda verificar cómo cambia el rendimiento con presupuestos simulados. |
| Elegir modelos de bajo consumo | Nanbeige 3B obtuvo 22/24 llamadas correctas dentro de 3 s en BFCL. Nemotron Bolt logró el mayor total en esa suite, 35/40, incluyendo 13/16 abstenciones. En texto a 8K sus picos observados superaron la línea base en 4.127 y 3.582 MiB, respectivamente. | Se comprobó la coexistencia de Bolt con ASR a 8K y 32K. Queda el presupuesto simulado de 8 GiB. |
| Elegir modelos para programación y herramientas | Glimmer INT4 acertó 30/30 predicciones de ejecución, 22 dentro de 5 s. Qwen4 acertó 23/24 llamadas requeridas en BFCL y Bolt lideró cuando la prueba exigía decidir si usar una herramienta. | Nueve variantes tienen puntaje sobre 81 ejemplos públicos. El diagnóstico de truncamientos se registra aparte. |
| Resolver las limitaciones de Qwen3.6 | Rerun de velocidad válido a 32/41 capas. Baseline registra truncamientos en visión, traducción y SQL. | Diagnóstico pareado de razonamiento y presupuesto para visión y traducción. |
| Determinar el perfil por hardware | Mediciones físicas en la RTX 4090. | Ensayos con presupuestos simulados de 8/12/16 GiB. Los cinco finalistas ya tienen mediciones 8K/32K con ASR en la 4090. |
| Identificar la especialización pequeña | Weightless coincide con la intervención en memoria; ECS y otros trabajos documentan mecanismos afines. | Identificación exacta del artículo visto y verificación nativa por motor. [Fuentes](local-models-intelligence-index-and-adapters.md#pista-aclarada-archivo-de-especialización-pequeño-y-actuación-interna). |

HiDock Model Host posterior: HTTP 200 · ready · 0 trabajos.

### Prueba de presupuestos de memoria a 8K

Se ejecutaron los mismos 12 casos por perfil en la RTX 4090. La simulación
reserva 2 GiB del presupuesto nominal y mide el incremento de VRAM
respecto de la línea base. Los tiempos corresponden a la 4090 y al
procesador de GAMESTATION.

| Variante | Presupuesto simulado | Capas CUDA | Pico adicional VRAM | Pico RAM del host | SQL | Herramientas | Media chrF++ de 4 traducciones |
|---|---:|---:|---:|---:|---:|---:|---:|
| Nanbeige 3B Q4_K_M | 8 GiB | 45/45 | 4.074 MiB | 25.652 MiB | 4/4 | 4/4 | 81,26 |
| Nemotron Bolt E4B Q4_K_M | 8 GiB | 43/43 | 3.574 MiB | 26.472 MiB | 4/4 | 4/4 | 89,84 |
| Gemma 4 12B Q4_K_M | 12 GiB | 49/49 | 8.162 MiB | 41.149 MiB | 4/4 | 4/4 | 75,00 |

Una traducción truncada de Gemma se puntúa con cero. Los cuatro casos por
tarea verifican la colocación y permiten comparar este subconjunto.
Gemma a 8 GiB, Glimmer a 12/16 GiB e Inkling a 12/16 GiB excedieron su
presupuesto al cargar con ajuste automático. En Glimmer a 16 GiB, el
motor cargó 53/53 capas y proyectó 14.606 MiB frente al límite incremental
de 14.336 MiB. La repetición usa menos capas en GPU y conserva los
mismos casos, contexto y presupuesto. Los recibos se guardan por separado,
en `extended/profile-results` y `extended/profile-results-explicit`
en el directorio de la prueba.

### Memoria observada en texto a 8K

Proyección de los picos medidos en la RTX 4090 sobre presupuestos incrementales que reservan 2 GiB. Se usa una ventana completa por variante y, para Qwen3.8, la repetición con cobertura completa. La columna indica en qué presupuesto entró la colocación observada. La sección de coexistencia registra los resultados físicos a 8K y 32K. Sigue pendiente la corrida con colocación ajustada.

| Variante | Pico incremental | Primer perfil compatible con el pico observado |
|---|---:|---:|
| Nemotron Bolt Q4_K_M | 3.582 MiB | 8 GiB |
| Nanbeige Q4_K_M | 4.127 MiB | 8 GiB |
| Gemma 4 Q4_K_M | 8.162 MiB | 12 GiB |
| Qwen4 IQ2_XS | 10.289 MiB | 16 GiB |
| Glimmer Q4_K_M | 14.790 MiB | 24 GiB |
| Glimmer INT4 | 15.004 MiB | 24 GiB |
| Inkling IQ4_NL | 16.249 MiB | 24 GiB |
| Qwen3.8 Q4_K_XL | 16.341 MiB | 24 GiB |
| Qwen3.6 Q4_K_M | 16.350 MiB | 24 GiB |

Qwen4 superó por 49 MiB el presupuesto incremental de 12 GiB con la reserva elegida. Su configuración medida merece un ensayo con colocación ajustada antes de excluirla de ese perfil. Cálculo reproducible en `resources-checkpoint-40.json` y `vram-profiles-checkpoint-40.json`, generados con `summarize-resources.cjs` y `project-vram-profiles.cjs`.

### Estado operativo del banco de pruebas

El recuento del registro de Qwen3.6 con presupuesto de 768 tokens confirma respuestas finales vacías con razonamiento y corte por longitud en 20/20 casos FLORES, 29/40 traducciones HiDock, 22/30 consultas SQL, 15/41 casos sintéticos de herramientas, 29/30 predicciones públicas de ejecución y 12/40 casos públicos de visión. La selección de elementos en capturas tuvo diez cortes en 20 casos, con nueve respuestas vacías. Esta configuración queda excluida como candidata por defecto para esas tareas por su tasa de respuestas incompletas. El diagnóstico pareado con otro presupuesto debe comprobar si mejora la entrega y medir cuánto cambia el tiempo hasta una respuesta correcta.

El 21 dic. a las 02:31 UTC, el coordinador de Glimmer y ASR pasó los controles de disponibilidad y publicó `coexistence/launch.json`. Windows rechazó la orden de inicio del Programador de tareas con `Access is denied` y el coordinador terminó con código 1. La carpeta remota tiene el registro de lanzamiento y el script, sin resultados, solicitudes ASR ni logs de inferencia. El trabajador exige un registro de lanzamiento de menos de 60 segundos. Para recuperar la secuencia hay que confirmar en GAMESTATION que la tarea no arrancó, conservar el registro vencido como evidencia y volver a iniciar el coordinador con una sesión que tenga acceso al Programador. La primera prueba de que se reanudó es un resultado nuevo o una solicitud ASR emitida por el trabajador con la identidad del intento nuevo. LiveCodeBench continúa esperando el resultado de coexistencia.

| Variante | Pesos GB | Prefill tok/s | Generación tok/s | Pico VRAM MiB | Inicio s | Calidad |
|---|---:|---:|---:|---:|---:|---:|
| glimmer-int4 | 15.69 | 3058.52 | 45.42 | 19084 | 9.687 | 4/4 |
| glimmer-q4km | 16.94 | 3022.94 | 41.87 | 20292 | 18.844 | 4/4 |
| qwen36-q4km · repetición 32/41 | 21.17 | 723.52 | 75.39 | 18399 | — | Velocidad únicamente |
| gemma4-q4km | 7.38 | 7596.11 | 84.41 | 9975 | 3.562 | 3/4 |
| qwen38-q4kxl | 17.66 | 3369.22 | 41.98 | 18834 | 6.578 | 4/4 |
| inkling2-iq4nl | 17.63 | 5604.94 | 107.76 | 19612 | 7.641 | 4/4 |
| nanbeige-q4km | 2.57 | 11155.71 | 154.24 | 4594 | 1.531 | 4/4 |
| nemotron-bolt-q4km | 5.34 | 19970.85 | 170.38 | 5304 | 2.547 | 4/4 |
| qwen4-iq2xs | 24.47 | 2210.98 | 138.22 | 14564 | 5.563 | 3/4 |

- Glimmer INT4 abliterado marcó 45,42 tok/s frente a 45,79 tok/s del oficial previo (0,8 % menos), con el mismo pico de 19.084 MiB. Q4_K_M fue más lento y ocupó más VRAM con 4/4 en ambos.
- Inkling 2 Mini marcó 107,76 tok/s y 4/4, 2,37 veces la velocidad sintética de generación de Glimmer INT4. Es candidato para comparar calidad en tareas más largas.
- Nemotron y Nanbeige lideraron el microbenchmark. Cuatro casos son insuficientes para inferir superioridad en tareas complejas.
- Qwen4 IQ2_XS alcanzó 138,22 tok/s y 3/4 con pesos mapeados también en CPU (aprox. 11 GiB), aunque el log muestra 42/42 capas CUDA.
- Qwen3.6: el verificador rechazó la primera prueba porque mezcló evidencia de colocación CUDA de 0/41 y 41/41 capas. La repetición aceptada fijó 32/41 capas y verificó el buffer CUDA. Sus cifras se refieren a esa configuración. El detalle y la ruta de evidencia figuran en la sección de repetición.

Calidad = cuatro casos de texto: aritmética, extracción JSON, respuesta con texto fuente y formato en español. Percepción, traducción, código, herramientas, RAM pico, contexto largo y convivencia con ASR quedan sin medición en esta tanda. Los puntajes del Intelligence Index pertenecen a las familias originales.

## Revisiones

- glimmer-int4 · mrfakename/Muse-Glimmer-1.5-30B-abliterated-GGUF · revisión 765cb7ae2727d12af19b7b1ab97ff3bab1cf8e64. Cuatro casos aprobados.
- glimmer-q4km · mrfakename/Muse-Glimmer-1.5-30B-abliterated-GGUF · revisión 765cb7ae2727d12af19b7b1ab97ff3bab1cf8e64. Cuatro casos aprobados.
- qwen36-q4km · mradermacher/Huihui-Qwen3.6-35B-A3B-abliterated-GGUF · revisión 0693fc2b47f66380f4b568b01e05195d22edd3a2. The loader log did not prove the requested CUDA offload
- gemma4-q4km · igorls/gemma-4-12B-it-heretic-GGUF · revisión f307c17c8c1a5095bfdb6cb94f18cb6f2c9f122c. Falló JSON.
- qwen38-q4kxl · mrfakename/Qwen3.8-27B-abliterated-GGUF · revisión df09dffdcc2689dbf68b9196f469867fe8569d6b. Cuatro casos aprobados.
- inkling2-iq4nl · mrfakename/Inkling-2-Mini-abliterated-GGUF · revisión cbc42796a74f4ecb9011b1a57d283969fe2eeb43. Cuatro casos aprobados.
- nanbeige-q4km · barozp/Nanbeige4.3-3B-Uncensored-GGUF · revisión 94df8cf09d5d5f693c495c63ab5191dd0724bbba. Cuatro casos aprobados.
- nemotron-bolt-q4km · mradermacher/Nemotron-3.5-Bolt-E4B-Abliterated-GGUF · revisión 03f9c2fa07d0be0b1873a8bf5b8c4b537db889bb. Cuatro casos aprobados.
- qwen4-iq2xs · SC117/Qwen4-35B-A3B-abliterated-UD-GGUF · revisión f0341d188c5a9b7b1189705216afc071a94646c7. Falló JSON.

## Latencia hasta una respuesta correcta

| Variante | VRAM base (MiB) | Pico adicional (MiB) | Mediana de respuesta correcta (s) | Casos correctos |
|---|---:|---:|---:|---:|
| glimmer-int4 | 4024 | 15060 | 2.438 | 4/4 |
| glimmer-q4km | 4024 | 16268 | 2.508 | 4/4 |
| gemma4-q4km | 1865 | 8110 | 2.078 | 3/4 |
| qwen38-q4kxl | 1894 | 16940 | 2.539 | 4/4 |
| inkling2-iq4nl | 1894 | 17718 | 1.359 | 4/4 |
| nanbeige-q4km | 1894 | 2700 | 1.398 | 4/4 |
| nemotron-bolt-q4km | 1886 | 3418 | 0.461 | 4/4 |
| qwen4-iq2xs | 1898 | 12666 | 0.437 | 3/4 |

El pico incremental usa la base de cada corrida de llama-bench, que varió entre 1.865 y 4.024 MiB. La mediana usa latencia HTTP total de los casos correctos de una corrida separada y se acompaña del número de aciertos.

## Repetición de Qwen3.6 con colocación explícita

Qwen3.6 35B-A3B Huihui Q4_K_M repitió pp512 y tg128 con 32/41 capas en CUDA. Prefill 723,52 ± 231,32 tok/s; generación 75,39 ± 2,20 tok/s; 15.410,31 MiB de buffer de pesos CUDA; pico de 18.399 MiB desde 1.987 MiB. Configuración con offload a RAM. Esto cierra el faltante de velocidad de la primera tabla para esta configuración, sin suplir su calidad HTTP ni la prueba de colocación automática. Fuente: .diagnostics/glimmer15/overnight/qwen36-q4km/explicit-placement/qwen36-explicit32-pp512-tg128-summary.json.

El ajuste automático anterior también dejó tres muestras crudas: prefill 4.336,46 ± 2.192,96 tok/s y generación 147,89 ± 26,29 tok/s. La carga final de esa ejecución puso 41/41 capas en GPU con 19.194,08 MiB de pesos CUDA y 981,63 MiB mapeados en CPU; el verificador inicial había confundido las líneas de sondeo con la carga final. La corrida fija de 32 capas mapeó 4.765,40 MiB en CPU. Son configuraciones distintas, con una dispersión de prefill particularmente alta en el ajuste automático. Datos: prior-fit-raw.json y prior-fit-final-allocation.log junto a la corrida de colocación explícita.

## Evaluación ampliada en curso

Tarea Windows Codex-HiDock-Extended-Quality-Perception confirmada Running tras la repetición de Qwen3.6. Evento inicial 2026-12-20 13:16:32 UTC. Hay 60 traducciones (20 FLORES-200, 40 sintéticas), 30 casos de SQL de solo lectura, 40 llamadas a herramientas simuladas y un flujo encadenado, 60 casos de visión sobre 20 capturas sintéticas. Se registran resultados por caso. Todavía no hay un ranking: esta ejecución y la cobertura de benchmarks públicos y contexto largo se integran cuando haya resultados.

### Benchmarks públicos en cola

Se volvieron a validar los insumos desde el staging de GAMESTATION: 30 de predicción de ejecución, 40 de BFCL, 40 de visión y 12 de generación de código. El verificador carga las fuentes y comprueba que no falten casos ni existan IDs duplicados. La evaluación de modelos sigue pendiente de la liberación de la GPU.

Codex-HiDock-Public-Candidate-Eval está iniciada y verificó la espera al cierre exitoso de Codex-HiDock-Extended-Quality-Perception. Sus entradas pasaron el preflight: 40 casos públicos de percepción (20 ChartQA y 20 OCRBench v2), 40 BFCL v4 (24 selección de herramienta y 16 abstención), y 30 de predicción del resultado de código LiveCodeBench Execution v2. Son muestras locales con revisiones y hashes fijados. Predicción de resultados y SQL sintético complementan la cobertura de código; la prueba de generación de LiveCodeBench Lite se programó aparte con aislamiento comprobado para la calificación. La coexistencia ASR + LLM espera que las dos tareas liberen la GPU para evitar resultados contaminados.

### Percepción, contexto largo y programación

Glimmer INT4 completó 60/60 casos de percepción sintética de HiDock, con 9,188 s de mediana y 9,453 s en el percentil 95 hasta una respuesta correcta. Faltan los demás candidatos y la evaluación pública para comparar.

La tarea separada Glimmer + Nemotron ASR está registrada en GAMESTATION. El coordinador local espera que ambas tareas anteriores vuelvan a Ready y confirma que no hay otro proceso de inferencia ni trabajo activo en Model Host antes de iniciar. Medirá 8K y 32K con y sin ASR. El registro de la tarea por sí solo no acredita coexistencia.

Para generación de código quedó preparada una muestra de LiveCodeBench Lite de 12 problemas Python stdio y 30 pruebas públicas. La verificación en Ubuntu/WSL comprobó aislamiento de las unidades de Windows, directorio personal y variables privadas, bloqueo de red y creación de subprocesos, y límites de CPU y salida. GAMESTATION generará texto y la estación local calificará las respuestas con las muestras públicas. Este resultado se reportará por separado del benchmark oficial con pruebas privadas.

### Cómo interpretar la memoria

La tarea de telemetría de GAMESTATION empezó el 20 de diciembre a las 13:30:44 UTC. Registró 23.028 MiB de VRAM y 64.836 MiB de RAM física visibles. El archivo host-telemetry.jsonl contiene mediciones del equipo completo aproximadamente cada dos segundos. El resumen por modelo y carril cruza timestamps de inicio y término con las muestras y marca ventanas parciales o con huecos superiores a cinco segundos. El pico muestreado es una cota inferior del pico real. Los buffers registrados por llama.cpp identifican por separado pesos mapeados en CPU y alojados en CUDA, KV y cómputo. Un buffer mapeado en CPU no mide RAM física efectivamente residente.

En los 60 casos de visión de Glimmer INT4, llama.cpp informó 53/53 capas, 14.225,66 MiB de pesos en CUDA y 721,42 MiB mapeados en CPU. La VRAM al quedar listo fue 16.971 MiB desde una base de 1.987 MiB. La telemetría de RAM comenzó después de ese carril, por lo que ese intervalo queda sin pico de RAM.

El cálculo de perfiles prueba un margen provisional de 2 GiB para Windows, el controlador y otros procesos. Por ejemplo, el Glimmer INT4 observado en visión con contexto de 8K necesitó 14.984 MiB adicionales tan pronto quedó listo con 53/53 capas. Ese reparto ya supera el presupuesto incremental de 14.336 MiB de una tarjeta de 16 GiB bajo esa reserva. No se ensayó una tarjeta de 16 GiB ni se midió un reparto alternativo de ese mismo modelo. Los resultados de perfiles se derivan mediante project-vram-profiles.cjs y se etiquetan como simulados.

La captura de generación tiene una tarea separada en GAMESTATION que espera el cierre de coexistencia. La calificación local espera que esa tarea termine y usa un conjunto de respuestas publicado por ella. El control positivo obtuvo 2/2 y el negativo 0/2 con los mismos ejemplos públicos de control.

### Comparación de calidad y latencia

En los 60 casos compartidos, Glimmer INT4 y Glimmer Q4_K_M acertaron 60/60. Las medianas sobre esa misma muestra fueron 9,188 s y 11,516 s respectivamente. La mediana de la razón por caso fue 1,2448, equivalente a un 24,5 % más de tiempo para Q4_K_M con las configuraciones probadas. INT4 usó 53/53 capas CUDA y Q4_K_M usó 48/53, con el proyector en CPU en ambos. La medición compara las configuraciones desplegables y no aísla el efecto de la cuantización.

El resumen público conserva denominadores separados para ChartQA, OCRBench v2, selección de herramientas, abstención, predicción de código y generación por dificultad. Para cada grupo se distingue acierto, fallo del modelo, error de infraestructura y caso sin calificar. Los percentiles de respuesta correcta se calculan únicamente sobre los aciertos y siempre se presentan junto con el denominador. En traducción se distingue chrF++ sobre respuestas completas, preservación literal y truncamiento por par de idiomas.

Los resúmenes reproducibles están en .diagnostics/glimmer15/analysis. Ejecutar summarize-extended.cjs y summarize-public.cjs sobre el directorio extended remoto, más el archivo de calificaciones para generación cuando esté disponible. Para comparar variantes de visión sobre los mismos IDs, ejecutar compare-vision-paired.cjs con extended y los nombres de ambas variantes.

### Contexto largo para candidatos de distintos tamaños

Además de Glimmer 1.5 INT4, quedaron registradas y en espera secuencial las pruebas de 8K y 32K para Inkling 2 Mini IQ4_NL y Nemotron Bolt E4B Q4_K_M. Las corridas usan archivos fijados por revisión y SHA-256, y guardan resultados independientes. Las configuraciones iniciales solicitan 46 y 43 capas respectivamente. Las métricas distinguirán arranque, latencia de la solicitud, contexto real y recursos durante la concurrencia. La prueba acredita solapamiento de solicitudes LLM/ASR cuando ambos terminan y sus intervalos se cruzan. El tiempo de ASR incluye preparación del motor.

### Ensayo de configuraciones para menos VRAM

La validación actual de los insumos en GAMESTATION confirmó ocho combinaciones modelo/presupuesto: Nanbeige y Nemotron a 8 GiB, Gemma a 8/12 GiB, y Glimmer e Inkling a 12/16 GiB. Son 12 IDs comunes por combinación, con cuatro casos por cada tarea de traducción, SQL y herramientas. Este control no ejecuta inferencia. La prueba del analizador de convivencia también confirmó que el resultado exige solapamiento de los intervalos y respuestas válidas con identidad ASR coincidente.

La tarea Codex-HiDock-Hardware-Profile-Simulation espera en GAMESTATION a que termine la evaluación principal y el último ensayo de ASR concurrente. Se prepararon ocho combinaciones de los presupuestos de 8, 12 y 16 GiB para Nanbeige 3B, Nemotron Bolt E4B, Gemma 4 12B, Glimmer INT4 e Inkling 2 Mini. Cada combinación repite los mismos 12 casos existentes de traducción, SQL y llamadas simuladas para medir el efecto del reparto, usando contexto 8K. La prueba mantiene 2 GiB de reserva, pide un margen de memoria a llama.cpp y verifica la colocación, el contexto y el pico incremental observado. Sigue ejecutándose físicamente en la 4090, por lo que sus latencias no representan las de una GPU de menor memoria o potencia. La opción de ajuste del motor es un objetivo de memoria, no un límite físico. [Documentación de llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md).

### Diagnóstico del presupuesto de respuesta de Qwen3.6

Al corte de 27 casos de visión, Qwen3.6 Q4_K_M acertó 22 y dejó cinco respuestas vacías tras agotar los 768 tokens de salida. Los cinco correspondían a selección en capturas y no registraron error de ejecución. La mediana entre aciertos fue 5,50 s y el p95 fue 7,58 s. El archivo failure-progress.json conserva los IDs y el diagnóstico de cada caso.

En GAMESTATION quedó en espera una repetición diagnóstica sobre hasta 12 de esos cortes y cuatro controles correctos del mismo tipo, manteniendo los pesos, las 32 capas CUDA y el contexto 8K. Compara razonamiento desactivado con 768 tokens frente a la configuración original con 1536 tokens. Esta prueba informa qué ajuste recupera una respuesta y cuánto cuesta en latencia. Sus resultados quedan aparte del puntaje original.

### Continuidad de los ensayos públicos

El lanzador principal de las suites públicas exige salida cero de la ronda ampliada. Quedó activa la tarea Codex-HiDock-Public-Continuity como recuperación si esa ronda termina con código distinto de cero y registra queue-end. Comprueba que ambos procesos originales estén Ready, que las suites públicas no tengan una corrida ya materializada, y espera a que concluya el resto de las tareas GPU antes de ocupar el host. El control de entrada verificó las ramas de éxito, cierre parcial, evidencia pública existente y ausencia de cierre. Las observaciones fallidas de la ronda anterior conservan su estado original.

### Resultado completo de visión de Qwen3.6

Qwen3.6 Q4_K_M terminó a las 13:46:03 UTC con 50/60 aciertos: 20/20 OCR, 20/20 lectura de gráficos y 10/20 selección de filas. Los diez fallos de selección agotaron el presupuesto de salida. Entregó 49/60 respuestas correctas antes de 8 s, entre ellas las 40 de OCR y gráficos. Glimmer INT4 entregó sus 60/60 antes de 12 s; Q4_K_M entregó 59/60 antes de ese plazo. Los umbrales de 5, 8, 12 y 20 segundos son puntos de comparación y no requisitos de producto.

### Criterio para elegir por tarea

- Para percepción, verificar OCR, gráficos y selección por separado. Presentar la fracción de todos los intentos que son correctos dentro de cada plazo junto con el p95 condicionado a un acierto. La configuración actual de Qwen3.6 queda como alternativa de lectura rápida; su 10/20 en selección impide tratarla como reemplazo directo de Glimmer para acciones en pantalla.
- Para herramientas, ponderar selección y argumentos exactos, abstención y encadenamiento. Una respuesta temprana con una llamada incorrecta no aporta al rendimiento útil.
- Para traducción, considerar cada dirección y los términos técnicos que se deben conservar. Una respuesta truncada se conserva en el denominador de cobertura.
- Para programación, mostrar resultados de predicción, SQL y generación por separado. Cada prueba mide una capacidad distinta.
- Aplicar el presupuesto de VRAM y la coexistencia con ASR después de filtrar por calidad de la tarea. Usar el índice externo para priorizar familias candidatas; basar la elección del derivado y su configuración en mediciones locales.

### Gemma 4 12B Heretic en visión

Gemma 4 12B Q4_K_M acertó los 60 casos sintéticos de HiDock, incluidos los 20 de selección. Las 60 respuestas fueron correctas en menos de cinco segundos. La mediana convencional fue 2,633 s frente a 9,188 s de Glimmer INT4 en la misma muestra. La razón pareada mediana fue 0,294. El p95 de Gemma fue 3,531 s. Usó 49/49 capas en CUDA, proyector en CPU y contexto 8K. Pico muestreado de VRAM del equipo 10.315 MiB a partir de 2.129 MiB, con 76 muestras durante el carril. Pico de RAM del equipo 41.445 MiB, que incluye procesos ajenos al modelo. El motor reportó 7.024,41 MiB de pesos en CUDA y 787,50 MiB mapeados en CPU.

Ese resultado admite Gemma como candidato para visión interactiva y como configuración a probar con presupuesto simulado de 12 GiB. La prueba pública y las pruebas de contexto largo admitidas siguen pendientes. Se registró una prueba específica de Gemma con 8K y 32K, con y sin ASR concurrente, que espera detrás de las tareas previamente activas.

### Evidencia local para reproducir el informe

La primera copia local reúne 52 archivos de GAMESTATION en .diagnostics/glimmer15/analysis/evidence-checkpoint-01. Conserva resultados por caso, velocidades crudas, manifiestos, entradas de los benchmarks, eventos y telemetría. Los registros de asignación se conservan como extractos de reparto y tamaños de buffers. El manifiesto snapshot.json declara el modo de captura y la huella de cada archivo. Se verificaron las 52 huellas con verify-snapshot.cjs y se reprodujeron desde esa copia los resúmenes de calidad, memoria y cobertura pública. Las colas estaban activas al tomarla. Qwen3.8 tenía 8/8 casos observados de visión, con 5,797 s de mediana en los aciertos.

El corte local evidence-checkpoint-04 conserva 63 archivos verificados, con las muestras crudas, el resumen y el extracto del log de colocación de la repetición explícita de Qwen3.6. summarize-throughput.cjs reprodujo los resultados desde esa copia local, validando la revisión, el hash de los pesos y la colocación 32/41 contra el manifiesto.

El corte evidence-checkpoint-10 conserva 73 archivos verificados y permite reproducir la ronda de velocidad, los 60 casos pareados de traducción y la ronda de SQL y herramientas hasta Inkling sin consultar GAMESTATION. Desde .diagnostics/glimmer15/analysis, ejecutar:

```sh
node verify-snapshot.cjs evidence-checkpoint-10
node summarize-throughput.cjs evidence-checkpoint-10 throughput-checkpoint-10.json
node summarize-task-success.cjs evidence-checkpoint-10/extended task-success-checkpoint-10.json
python compare-translations.py evidence-checkpoint-10/extended glimmer-int4 inkling2-iq4nl inkling-glimmer-translation-checkpoint-10.json
```

Los puntajes recuperados desde esa copia incluyen 30/30 SQL, 30/30 llamadas y p95 de 1,515 s en Inkling. Los resultados que maduran después del corte requieren una copia posterior. Los identificadores, revisiones y huellas de los pesos están en overnight/manifest.json de la copia. Los pesos se mantienen fuera del informe.

### Salud del host durante la ronda

El cliente autenticado de HiDock confirmó HTTP 200, Model Host 0.6.4 en estado ready, dispositivo CUDA, cero trabajos activos y presencia de Nemotron 3.5 ASR Streaming 0.6B en la lista de ASR. La ronda de LLM es una tarea externa y por eso puede seguir usando la GPU mientras Model Host informa cero trabajos propios. Esta lectura verifica disponibilidad del servicio, no ejecución ASR concurrente. Los campos de salud necesarios están en host-health-progress.json.

### Calificación independiente de ES→EN y EN→ES

Al completar las respuestas se calculará chrF++ y BLEU de corpus con SacreBLEU 2.5.1 por dirección y conjunto, además del chrF++ por oración que ya genera el ejecutor. El resumen publica métricas sobre todos los intentos, representando errores o truncamientos con hipótesis vacías, y chrF++ separado para respuestas completas. Los casos pendientes se identifican en la cobertura, no se imputan. Se probó el caso de referencia exacta, un truncamiento con texto aparentemente correcto y un caso pendiente. Los tres quedaron diferenciados. El resumen de traducción al momento de esa prueba no contenía resultados de modelos: GAMESTATION seguía con visión.

### Qwen3.8 27B en visión

Qwen3.8 Q4_K_XL completó 60/60 a las 13:55:24 UTC con 61/66 capas en CUDA y proyector en CPU. Las 60 respuestas correctas llegaron en 8 s o menos. La mediana convencional fue 5,797 s. Frente a Gemma 4 12B, que también acertó las 60 con mediana de 2,633 s, la razón de latencia pareada fue 2,205. Gemma lleva ventaja en esta muestra y ambas variantes siguen sujetas a la prueba pública.

### Almacenamiento compartido y pruebas concurrentes

El usuario confirmó que GAMESTATION y Workstation están midiendo transferencias y almacenamiento en paralelo. Desde ese aviso, los tiempos de arranque, carga de pesos, verificación y cualquier latencia que dependa de lecturas, memoria o tráfico de red se reportan como mediciones bajo carga compartida. Si la diferencia entre candidatos es estrecha y cambia la elección, queda pendiente confirmarla en una corrida sin transferencias concurrentes.

Los pesos de esta evaluación están en C: de GAMESTATION, bajo el directorio de staging local de HiDock. Al comprobarlo, C: tenía 160,9 GiB libres y D: 70,5 GiB libres. Se detuvo exclusivamente la tarea de candidatos adicionales mientras aún esperaba, antes de transferir sus 63,5 GB de pesos. Los modelos existentes permanecen en su ubicación. La ronda principal sigue y conserva su proyector de Qwen4 ya previsto, de 0,61 GB, que puede descargarse al llegar a esa prueba. No se agrega una descarga de Unsloth durante las mediciones compartidas.

La captura del usuario muestra unsloth/Muse-Glimmer-1.5-30B-GGUF, una cuantización del mismo checkpoint 30B. UD-Q4_K_XL figura en aproximadamente 15,7 GB, similar al INT4 abliterado ya medido; UD-IQ2_XXS figura en 10,7 GB de pesos, con calidad sin medir. La tanda existente usó el INT4 de Meta como referencia y los INT4/Q4_K_M abliterados de mrfakename. El repositorio de Unsloth quedó como referencia de opciones de cuantización sin corrida propia. [Ficha de Unsloth](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF).

La sesión de ComfyUI de GAMESTATION confirmó Workstation F:/HiDock/ModelArchive como destino separado y avisó que sus transferencias grandes habían terminado. Archivamos los 15.686.273.440 bytes de la referencia oficial Meta INT4, con hash en transferencia y segunda lectura desde el destino. Se retiró únicamente su copia de staging tras verificar el archivo. C: pasó de 160,9 a 174,9 GiB libres en las observaciones antes y después. La preparación antigua tiene un marcador para evitar redescarga; restore-reference.py devuelve la copia verificada desde Workstation si vuelve a necesitarse. Las cargas activas permanecen locales y la ronda ampliada pasó a texto con Glimmer INT4.

Ver [investigación de inferencia, especialización y control de velocidad/calidad](local-inference-performance-and-specialization.md) para la propuesta de producto, fuentes, límites de evidencia y pruebas de caché fría/caliente.

Los tres candidatos adicionales tienen revisiones y hashes fijados. La tarea está registrada y detenida antes de crear el directorio de resultados o descargar pesos. El catálogo de staging confirma que ninguno de los tres está presente.

Se verificó el manifiesto que leería el ejecutor desde GAMESTATION y la selección de 131 casos de texto. Nanbeige 4.3 33B Heretic Q4_K_M pesa 20.051.493.440 bytes, K2-Horizon-MoVA 36B-A4B Heretic Q4_K_M pesa 22.368.021.056 bytes y K2-Horizon 32B Heretic Q4_K_M pesa 21.075.787.776 bytes. En conjunto son 63,50 GB (59,14 GiB), antes de reservar espacio para parciales o proyectores. El ejecutor registrado obtiene pesos en el staging local de `overnight` y solo ejecuta texto. Para incorporar estos candidatos sin descargar dos veces, falta dirigir la descarga reanudable y verificada al archivo de Workstation, definir la copia temporal de cada candidato para GAMESTATION y comprobar por separado si MoVA tiene un proyector compatible. La validación del manifiesto no mide inferencia ni acredita que el modelo cargue.

Se prepararon en `.diagnostics/glimmer15/analysis` el auxiliar `stage-additional-model.py` y una versión de `additional-candidates.py` que requiere seleccionar un solo modelo y comprueba la copia local antes de inferencia, sin descargarla. El auxiliar reutiliza la descarga reanudable existente para publicar en el archivo de Workstation y puede reanudar una copia parcial hacia GAMESTATION. Una prueba con archivos pequeños confirmó reanudación, reutilización del destino verificado y rechazo de un parcial corrupto. Las versiones preparadas aún no se aplicaron a la tarea registrada y no se iniciaron transferencias. Sigue pendiente verificar el proyector de MoVA y ejecutar cada modelo.

| Variante adicional | Pesos en disco | Primera colocación CUDA a ensayar |
|---|---:|---:|
| Nanbeige 4.3 33B Heretic Q4_K_M | 18,67 GiB | 46 capas |
| K2 Horizon MoVA 36B-A4B Heretic Q4_K_M | 20,83 GiB | 36 capas |
| K2 Horizon 32B Heretic Q4_K_M | 19,63 GiB | 45 capas |

En esta observación, GAMESTATION C: tenía 174,94 GiB libres. Los tres archivos sumarían 59,13 GiB en una descarga conjunta, antes de cualquier dato temporal. El peso en disco no establece VRAM, compatibilidad ni calidad. La ejecución adicional debe coordinar el almacenamiento compartido y usar artefactos reutilizables, luego verificar el arranque, la colocación efectiva y los casos de texto por candidato. La cola actual sigue consumiendo solamente sus pesos ya presentes.

### Cierre de visión sintética

Los siete modelos con proyector completaron sus 60 pruebas. Seis obtuvieron 60/60 y Qwen3.6 obtuvo 50/60. Gemma 4 y Inkling 2 Mini entregaron correctamente los 60 casos antes de 5 s. Inkling tuvo p50 de 2,391 s y p95 de 3,672 s frente a 2,625 s y 3,531 s de Gemma con el mismo cálculo. Por caso, Inkling/Gemma tuvo una razón mediana de 1,245, aunque comparar las dos medianas globales da el orden opuesto. Esto justifica revisar la distribución y el tipo de caso antes de declarar un ganador por velocidad. Gemma usó 8.186 MiB incrementales de VRAM muestreada, Inkling 16.038 MiB. Qwen4 IQ2_XS acertó 60/60, p50 3,172 s, p95 3,515 s, VRAM incremental 10.026 MiB y 33/42 capas. Son configuraciones de la 4090. Los picos RAM del sistema no se atribuyen por completo a los modelos.

Nanbeige 3B y Nemotron Bolt quedaron sin prueba de visión porque no hay proyector en el manifiesto. Su evaluación de texto se mantiene. Los resultados públicos de visión siguen pendientes.

### Primera referencia completa de traducción

Glimmer INT4 terminó 60/60 ejemplos sin truncamientos ni fallos de ejecución. En FLORES-200, ES→EN obtuvo chrF++ 62,56 y BLEU 39,25, y EN→ES chrF++ 54,70 y BLEU 29,16, con 10 ejemplos por sentido. En los 40 enunciados sintéticos de HiDock, chrF++ fue 96,88 y 98,01 respectivamente y conservó los nombres y números en los 40 casos. Los sintéticos proceden de diez plantillas cortas con dos variaciones, por lo que esas cifras no se extrapolan a documentación especializada ni conversaciones largas. La corrida pasó a los casos SQL después de traducción.

### Primera referencia de SQL y herramientas

Glimmer INT4 acertó las 30 consultas SQL de solo lectura. Cada consulta se comparó contra el resultado de referencia en tres bases sintéticas, con mediana de 2,015 s y 29/30 correctas antes de 3 s. En el corte de herramientas observado, seleccionó herramienta y argumentos exactos en los nueve casos que esperaban una llamada y se abstuvo correctamente en tres casos que no la necesitaban. El flujo encadenado y la suite pública BFCL seguían pendientes. Las métricas para reportar nombre, argumentos, llamadas extra, abstención y pasos encadenados se reproducen con summarize-task-success.cjs.

Glimmer INT4 completó los 131 casos de texto a las 14:07:52 UTC. En herramientas acertó las 30 llamadas previstas con argumentos exactos, todas en 3 s o menos, y se abstuvo en 10/10 casos. La mediana fue 2,391 s en llamadas y 1,344 s en abstenciones. Completó el flujo de dos llamadas dependientes y respuesta final en 6,125 s. La suite usó funciones simuladas y resultados controlados. El dato de encadenamiento es un solo caso; la generalización a esquemas ajenos a los de HiDock depende de BFCL y de más flujos.

### Comparación pareada de traducción Glimmer

Ambas variantes contestaron los mismos 60 casos completos. Los 40 casos sintéticos conservaron los nombres y números exigidos en ambas variantes.

| Corpus | Dirección | Casos | INT4 chrF++ | Q4_K_M chrF++ | Mediana de latencia Q4_K_M / INT4 por caso |
|---|---|---:|---:|---:|---:|
| FLORES-200 | ES→EN | 10 | 62.56 | 61.57 | 2.32× |
| FLORES-200 | EN→ES | 10 | 54.70 | 53.25 | 2.30× |
| HiDock synthetic | ES→EN | 20 | 96.88 | 97.77 | 2.05× |
| HiDock synthetic | EN→ES | 20 | 98.01 | 98.01 | 1.89× |

INT4 es la variante de Glimmer que pasa primero a la comparación de traducción entre familias. Esta prueba es limitada por tamaño y mide coincidencia con una traducción de referencia y latencia a respuesta completa. No atribuye la diferencia a la cuantización ni reemplaza la revisión humana. Reproducir con compare-translations.py sobre extended, con glimmer-int4 y glimmer-q4km.

### Comparación de SQL de solo lectura

Mismos 30 casos de SQL y comparación de resultados contra tres bases de prueba por consulta. Mediana y p95 calculados entre aciertos con rango más próximo.

| Variante | Aciertos | Mediana | p95 | Correcta en ≤3 s | Correcta en ≤5 s |
|---|---:|---:|---:|---:|---:|
| glimmer-int4 | 30/30 | 2.015 s | 2.562 s | 29/30 | 30/30 |
| glimmer-q4km | 30/30 | 4.672 s | 6.078 s | 0/30 | 16/30 |
| gemma4-q4km | 28/30 | 2.625 s | 4.359 s | 22/30 | 28/30 |
| qwen36-q4km · 32/41 CUDA | 8/30 | 9.594 s | 10.516 s | 0/30 | 1/30 |
| qwen38-q4kxl · 61/66 CUDA | 30/30 | 5.984 s | 9.078 s | 0/30 | 9/30 |
| inkling2-iq4nl · 46/49 CUDA | 30/30 | 2.297 s | 3.500 s | 26/30 | 30/30 |
| nanbeige-q4km · 45/45 CUDA | 30/30 | 1.422 s | 2.516 s | 30/30 | 30/30 |
| nemotron-bolt-q4km · 43/43 CUDA | 30/30 | 0.703 s | 1.391 s | 30/30 | 30/30 |
| qwen4-iq2xs · 33/42 CUDA | 27/30 | 1.578 s | 2.187 s | 27/30 | 27/30 |

En texto a 8K, el log del cargador confirma 32/41 capas CUDA, 15.410,31 MiB de pesos en CUDA y 4.765,40 MiB mapeados en CPU. Qwen3.6 completó ocho consultas correctas. Los otros 22 intentos alcanzaron el límite de 768 tokens sin una consulta correcta, sin errores de ejecución del motor. La mediana y el p95 de esta fila se calculan sobre esos ocho aciertos.

Gemma falló coding-023 al agotar la salida y coding-024 al terminar con una consulta que no pasó la comparación de resultados.

Para estas consultas, Nemotron Bolt y Nanbeige alcanzaron 30/30 en hasta 3 s. Bolt obtuvo el menor p95 y Glimmer INT4 alcanzó 29/30 en el mismo plazo. SQL de solo lectura es una prueba acotada de generación estructurada. La elección para programación general también requiere los ensayos de ejecución y generación de LiveCodeBench.

### Comparación de llamadas de herramientas Glimmer

Ambas variantes terminaron los 41 casos de herramientas. Seleccionaron el nombre y los argumentos exactos en 30/30 llamadas, se abstuvieron en 10/10 casos apropiados y completaron un encadenamiento de dos llamadas. No hubo llamadas extra ni truncamientos.

| Variante | Llamada correcta en ≤3 s | Mediana de llamada | p95 de llamada | Mediana de abstención | Encadenamiento con respuesta final |
|---|---:|---:|---:|---:|---:|
| Glimmer INT4 | 30/30 | 2.391 s | 2.781 s | 1.344 s | 6.125 s |
| Glimmer Q4_K_M | 0/30 | 5.390 s | 6.016 s | 2.859 s | 13.187 s |

INT4 avanza como variante de Glimmer para herramientas interactivas. Son herramientas simuladas de HiDock con resultados controlados. La elección entre familias depende también de BFCL, y el encadenamiento de dos pasos aporta un solo caso por variante.

### Memoria y colocación de Glimmer en el ensayo de texto

Ambas variantes completaron 131 casos a 8K. La telemetría cubrió las ventanas completas tras el arranque, con intervalos máximos de 2,07 y 2,10 s. El pico incremental usa la misma base observada de 2.153 MiB. La RAM total incluye otras aplicaciones. Los pesos reportados por el cargador indican tamaños de buffers y mapeos.

| Variante | Capas CUDA | Pesos en CUDA | Pesos mapeados en CPU | Pico incremental de VRAM | Pico de RAM del sistema |
|---|---:|---:|---:|---:|---:|
| Glimmer INT4 | 53/53 | 14.225,66 MiB | 721,42 MiB | 15.004 MiB | 40.344 MiB |
| Glimmer Q4_K_M | 48/53 | 13.952,86 MiB | 2.185,39 MiB | 14.790 MiB | 41.538 MiB |

Los resultados de latencia caracterizan estas configuraciones completas. Q4_K_M usó cinco capas menos en CUDA y mapeó más pesos en CPU. El pico incremental de VRAM en texto a 8K y el pico de la primera prueba de throughput corresponden a colocaciones distintas.

### VRAM, RAM y capas CUDA en texto a 8K

La columna incremental resta la lectura de VRAM inmediatamente anterior al arranque al pico observado. La RAM corresponde a todo GAMESTATION. La ventana de Qwen3.8 es la segunda sesión, desde la recuperación hasta el fin de la variante. El corte previo a la interrupción conserva su propia telemetría.

| Variante | Capas CUDA | VRAM pico del equipo (MiB) | VRAM sobre la línea base (MiB) | RAM pico del equipo (MiB) |
|---|---:|---:|---:|---:|
| glimmer-int4 | 53/53 | 17157 | 15004 | 40344 |
| glimmer-q4km | 48/53 | 16943 | 14790 | 41538 |
| qwen36-q4km | 32/41 | 18503 | 16350 | 48402 |
| gemma4-q4km | 49/49 | 10315 | 8162 | 41106 |
| qwen38-q4kxl | 61/66 | 18343 | 16341 | 33156 |
| inkling2-iq4nl | 46/49 | 18350 | 16249 | 37094 |
| nanbeige-q4km | 45/45 | 6209 | 4127 | 18567 |
| nemotron-bolt-q4km | 43/43 | 5545 | 3582 | 15985 |
| qwen4-iq2xs | 33/42 | 12252 | 10289 | 32206 |

### Qwen3.6 y el límite de salida en traducción

En el corte de los primeros cinco casos FLORES, los cinco consumieron los 768 tokens de salida, terminaron con length y entregaron cero caracteres de respuesta final. El motor reportó entre 2.430 y 3.373 caracteres de razonamiento, sin error de ejecución. Las latencias fueron de 10,875 a 12,062 s. El servidor estaba listo a 8K con 32/41 capas CUDA. Esto demuestra una falla de entrega para esos casos con la configuración ensayada. La calidad de una traducción completa no se puede estimar a partir de esas respuestas vacías.

El diagnóstico ya en espera cubre las selecciones visuales afectadas. El mismo trabajo en cola incluye ahora los 60 casos de traducción con razonamiento deshabilitado a 768 y con razonamiento por defecto a 1.536, en archivos independientes. La prueba de selección y compilación pasó y se reinició únicamente la tarea diagnóstica mientras esperaba su turno. La corrida de referencia continúa con su configuración original.

La verificación posterior corrigió el estado de la tarea diagnóstica: Task Scheduler registró el reinicio y después pasó a Ready con resultado 0, pero el log conservó la fecha de la espera original y no se creó el directorio de resultados. La copia remota del código quedó verificada. Hace falta confirmar un proceso nuevo con log fresco antes de considerar este diagnóstico efectivamente en espera. La corrida principal, independiente, siguió generando filas.

El corte reproducible evidence-checkpoint-05 conserva 65 archivos verificados. En los 33 casos de traducción compartidos al capturarlo, Qwen3.6 entregó 2 respuestas completas y 31 truncamientos. El comparador pareado procesó las filas locales, por lo que la medición original sigue disponible de forma independiente de los retests. El acceso de lectura al staging siguió operativo, mientras el control remoto del programador rechazó la consulta.

A las 14:28:47 UTC, la sesión local de GAMESTATION confirmó que la espera original quedó huérfana al terminar su proceso padre. Tras verificar que no tenía un proceso de inferencia hijo, detuvo solo esa espera y arrancó una vez la tarea existente con el código actualizado. Se verificaron un PID nuevo, estado Running y log nuevo de espera. El diagnóstico está en espera de los benchmarks y las pruebas de coexistencia, con la ronda principal activa.

La referencia de traducción de Qwen3.6 terminó los 60 casos con 11 respuestas completas y 49 truncamientos. Los 20 casos FLORES se truncaron. Los 11 completos provinieron de los 40 sintéticos. Con esta configuración, el problema de entrega se observó en ambos sentidos de traducción. El resultado no mide la calidad que podría obtenerse tras ajustar la configuración. [Diseño para combinar rutas por tarea, MoE y especialización](local-inference-performance-and-specialization.md#combining-task-routing-moe-and-activation-steering).

El p95 por intento FLORES fue 12,062 s de ES→EN y 11,172 s de EN→ES, con cero respuestas completas. En los sintéticos, el p95 entre completadas fue 9,875 s (6/20) y 8,391 s (5/20); el p95 de todos los intentos fue 11,265 s en ambos sentidos. Este desglose evita que la latencia de los pocos casos completos oculte el coste de intentos truncados.

### Diagnóstico pareado de Qwen3.6 en visión

Con el mismo checkpoint, contexto 8K, 32/41 capas CUDA y los mismos 13
casos visuales, Qwen3.6 entregó 13/13 respuestas con razonamiento
desactivado y límite de 768 tokens, y 13/13 con razonamiento activo
y límite de 1.536 tokens. La calidad pasó de 4/13 a 13/13. Los dos
ajustes cambiaron juntos, así que el pareo mide el efecto de la
configuración completa. Esta tanda está seleccionada para diagnosticar
fallas previas. El puntaje ChartQA/OCRBench de la configuración de
referencia se conserva en el cuadro. Recibos en
`extended/reasoning-results`.

### Recuperación de traducción de Qwen3.6

Al desactivar razonamiento con el mismo límite de 768 tokens,
Qwen3.6 entregó texto en 60/60 casos. La configuración inicial había
truncado los mismos 60. Con SacreBLEU 2.5.1 obtuvo chrF++ de FLORES
58,12 ES→EN y 51,87 EN→ES. Los p95 fueron 1,469 y 0,890 s.
En el conjunto sintético de HiDock obtuvo 97,77 y 93,97 en las
mismas direcciones. El pareo se guarda en
`.diagnostics/glimmer15/analysis/qwen36-disabled-baseline.json`.
La configuración de 1.536 tokens con razonamiento se mide aparte.
El cambio recupera la entrega en traducción y queda acotado a esa tarea.

### Qwen3.6 en herramientas simuladas

Qwen3.6 terminó los 131 casos de texto. En los 30 que pedían una llamada produjo 21 aciertos completos, eligió el nombre exacto 22 veces y omitió ocho llamadas. Nueve entraron en truncamiento. Diez aciertos llegaron en tres segundos y once en cinco segundos, con p95 de 10,813 s entre aciertos. En los diez casos sin llamada esperada, cuatro abstenciones terminaron correctamente y seis se truncaron, sin llamadas inesperadas. Completó el único flujo de dos pasos y su respuesta final en 5,547 s. La muestra de encadenamiento no compensa la tasa de entrega en las solicitudes individuales.

El siguiente modelo del mismo ensayo, Gemma 4 12B Heretic Q4_K_M, comenzó con 8K y 49/49 capas CUDA confirmadas.

La telemetría cubrió toda la ventana de texto de Qwen3.6 con 608 muestras. El pico fue 18.503 MiB de VRAM total desde una base de 2.153 MiB, equivalente a 16.350 MiB incrementales. La RAM del sistema alcanzó 48.402 MiB con otras aplicaciones activas. El log del ejecutor separa los 4.765,40 MiB de pesos mapeados en CPU de ese máximo del sistema.

### Primera comparación de traducción de Gemma 4

Gemma 4 12B Heretic Q4_K_M completó 6/20 respuestas FLORES, 4/10 ES→EN y 2/10 EN→ES; los restantes 14 casos llegaron al límite de salida. Glimmer INT4 completó los mismos 20/20. En los casos completos de ambas variantes, la mediana del cociente de latencia Gemma/Glimmer fue 3,41× y 3,49× respectivamente, sobre grupos de cuatro y dos pares. Los chrF++ 21,44 y 10,27 de Gemma incluyen los intentos truncados como hipótesis vacías. El hallazgo limita el uso de la configuración actual para traducción interactiva. La medición de texto sigue con las pruebas sintéticas, SQL y herramientas.

Gemma completó los 40 casos sintéticos y conservó todos los nombres y números, igual que Glimmer INT4. ChrF++ fue 97,77 ES→EN y 97,79 EN→ES frente a 96,88 y 98,01 de Glimmer. Gemma tardó 1,46× por caso en mediana, en ambos sentidos. La divergencia entre 40/40 en las plantillas breves y 6/20 en FLORES justifica exigir cobertura en ambos conjuntos al seleccionar el modelo. La fase de SQL comenzó después de los 60 casos.

### Gemma 4 en herramientas simuladas y memoria a 8K

Gemma completó los 131 casos de texto. Acertó las 30 llamadas de herramienta con el nombre y argumentos exactos, todas antes de tres segundos. Mediana 1,563 s y p95 2,047 s frente a 2,391 y 2,781 s de Glimmer INT4. Las diez abstenciones fueron correctas, pero su p95 fue 3,766 s frente a 1,375 s de Glimmer INT4. Ambos resolvieron el único flujo encadenado, en 3,047 s y 6,125 s, respectivamente. Por ahora Gemma es candidato para llamadas de herramienta interactivas con menos memoria. BFCL y la coexistencia con ASR siguen siendo necesarios para asignarle el rol.

En las 233 muestras que cubren la ventana de texto completa, Gemma alcanzó 10.315 MiB de VRAM total, 8.162 MiB sobre la misma base de 2.153 MiB. Glimmer INT4 alcanzó 15.004 MiB incrementales. El pico de RAM del sistema durante Gemma fue 41.106 MiB. El cargador reportó 7.024,41 MiB en CUDA y 787,50 MiB mapeados en CPU. La comparación corresponde a la RTX 4090. El pico total supera 8 GiB.

El corte evidence-checkpoint-07 verificó 68 archivos y permitió volver a calcular las traducciones pareadas, los 28/30 en SQL, los 30/30 en herramientas y el pico de memoria de Gemma mediante la copia local. Qwen3.8 27B Q4_K_XL inició después, con 61/66 capas CUDA y contexto 8192 confirmados.

### Comparación de cobertura y latencia de traducción

Cada celda muestra respuestas completas, chrF++ sobre todos los intentos y p95 de tiempo de intento. En el cálculo de chrF++ los truncamientos se contabilizan como respuestas vacías. El p95 de intento refleja el tiempo consumido aunque no haya respuesta.

| Variante | FLORES ES→EN | FLORES EN→ES | HiDock ES→EN | HiDock EN→ES |
|---|---|---|---|---|
| gemma4-q4km | 4/10 · 21.44 · 9.33 s | 2/10 · 10.27 · 9.33 s | 20/20 · 97.77 · 3.69 s | 20/20 · 97.79 · 4.53 s |
| glimmer-int4 | 10/10 · 62.56 · 3.62 s | 10/10 · 54.70 · 3.67 s | 20/20 · 96.88 · 2.86 s | 20/20 · 98.01 · 2.75 s |
| glimmer-q4km | 10/10 · 61.57 · 9.20 s | 10/10 · 53.25 · 7.97 s | 20/20 · 97.77 · 4.77 s | 20/20 · 98.01 · 5.64 s |
| qwen36-q4km | 0/10 · 0.00 · 12.06 s | 0/10 · 0.00 · 11.17 s | 6/20 · 27.78 · 11.27 s | 5/20 · 31.25 · 11.27 s |
| qwen38-q4kxl | 8/10 · 46.83 · 34.09 s | 9/10 · 47.97 · 33.98 s | 20/20 · 97.77 · 8.66 s | 20/20 · 99.00 · 9.63 s |
| inkling2-iq4nl | 9/10 · 52.28 · 10.44 s | 9/10 · 43.52 · 9.69 s | 20/20 · 95.62 · 3.00 s | 20/20 · 98.01 · 3.61 s |
| nanbeige-q4km | 9/10 · 50.74 · 5.03 s | 10/10 · 51.25 · 3.89 s | 20/20 · 83.28 · 1.27 s | 20/20 · 92.19 · 1.64 s |
| nemotron-bolt-q4km | 10/10 · 59.49 · 2.44 s | 10/10 · 51.21 · 3.55 s | 20/20 · 94.55 · 0.91 s | 20/20 · 97.20 · 1.42 s |
| qwen4-iq2xs | 10/10 · 60.47 · 4.34 s | 10/10 · 53.85 · 3.64 s | 20/20 · 98.65 · 2.06 s | 20/20 · 98.01 · 1.94 s |

### Comparación de herramientas entre familias

Se incluyen configuraciones que completaron las 30 solicitudes de llamada, 10 abstenciones y el caso encadenado. El p95 se calcula entre aciertos. Los plazos usan todos los casos de la categoría como denominador.

| Variante | Llamadas correctas | Correctas en ≤3 s | p95 de llamada | Abstenciones correctas | p95 de abstención | Flujo de dos pasos |
|---|---:|---:|---:|---:|---:|---:|
| glimmer-int4 | 30/30 | 30/30 | 2.781 s | 10/10 | 1.375 s | 6.125 s |
| glimmer-q4km | 30/30 | 0/30 | 6.016 s | 10/10 | 2.906 s | 13.187 s |
| gemma4-q4km | 30/30 | 30/30 | 2.047 s | 10/10 | 3.766 s | 3.047 s |
| qwen36-q4km | 21/30 | 10/30 | 10.813 s | 4/10 | 8.344 s | 5.547 s |
| qwen38-q4kxl | 30/30 | 10/30 | 4.218 s | 10/10 | 5.390 s | 10.250 s |
| inkling2-iq4nl | 30/30 | 30/30 | 1.515 s | 10/10 | 2.656 s | 3.344 s |
| nanbeige-q4km | 30/30 | 30/30 | 0.938 s | 10/10 | 1.110 s | 1.875 s |
| nemotron-bolt-q4km | 30/30 | 30/30 | 1.640 s | 10/10 | 2.203 s | 5.063 s |
| qwen4-iq2xs | 30/30 | 30/30 | 1.328 s | 10/10 | 1.532 s | 2.968 s |

### Primer corte de Qwen3.8 a 8K

La carga registró 61/66 capas CUDA, 14.714,49 MiB de pesos en CUDA y 1.781,61 MiB mapeados en CPU. De los cinco primeros casos de traducción, cuatro entregaron texto completo en 15,89–27,41 s y uno consumió los 768 tokens sin texto final en 34,09 s. Aun las respuestas completas ya superan los plazos interactivos de la comparación. Se debe conservar la cobertura total para evaluar su utilidad en tareas sin ese límite de tiempo.

El orden de texto observado tras los cuatro modelos completos es Qwen3.8, Inkling 2 Mini, Nanbeige 3B, Nemotron Bolt y Qwen4. Al séptimo resultado de Qwen3.8, la mediana temprana era 26,797 s por traducción. La cola inició a las 13:16:32 UTC y tiene un límite interno de siete horas antes del límite de ocho horas de Task Scheduler. Las primeras traducciones no permiten extrapolar el fin de la cola porque varían el tipo de caso y el rendimiento por modelo.

### Recuperación de la cola del 21 de diciembre

La primera ejecución se detuvo con 18 filas de Qwen3.8 y sin marcador de fin. Task Scheduler mostraba Ready y código 0, pero faltaba el cierre en el log y no había llama-server activo. La causa de la interrupción no quedó confirmada. evidence-checkpoint-08 preserva 69 archivos verificados de ese intento.

Se comprobaron los tamaños de los 17 archivos del manifiesto antes de arrancar la tarea existente a las 00:05:59 UTC. La cola revalidó modelos y reusó los casos de visión ya puntuados sin relanzar esas inferencias. El muestreo volvió a escribir tras abrir el registro en modo de anexado y conservar la serie anterior. También se restablecieron las esperas de las pruebas públicas, generación, presupuestos de VRAM y diagnóstico de razonamiento, y se volvieron a iniciar los coordinadores de convivencia. No hay resultados nuevos de esas pruebas hasta su ejecución efectiva.

El reinicio retomó Qwen3.8 con 61/66 capas CUDA y avanzó a 25 filas sin repetir las primeras 18. En los 20 casos FLORES completos como conjunto, Qwen3.8 entregó 17 traducciones y truncó tres. Obtuvo chrF++ 46,83 ES→EN y 47,97 EN→ES, con los truncamientos contabilizados como vacíos. Glimmer INT4 entregó 20/20 y obtuvo 62,56 y 54,70. Entre pares con respuesta completa en ambos modelos, Qwen3.8 tardó 6,16× en ES→EN y 7,69× en EN→ES en la mediana del cociente por caso. El corte incluye el cambio de sesión de GAMESTATION y la misma colocación CUDA.

Se recuperaron también la tarea de continuidad pública y el evaluador local de generación. El paquete de Ubuntu se extrajo a un directorio temporal sin instalarlo en el sistema. El evaluador pasó el control de aislamiento de archivos, entorno, procesos y red y volvió a obtener 2/2 para la solución de control correcta y 0/2 para la incorrecta. El proceso de calificación espera las respuestas de GAMESTATION. El alcance sigue siendo las pruebas públicas seleccionadas, sin resultados de modelos en esta fase.

Qwen3.8 completó los 131 casos de texto. Las 30 llamadas fueron exactas y llegaron en cinco segundos o menos. En las abstenciones, siete de diez llegaron en ese plazo. El flujo encadenado pasó una vez. Estos resultados de herramientas proceden de la sesión posterior al reinicio.

### Inkling 2 Mini IQ4_NL en traducción pública

En los 20 casos pareados de FLORES-200, Inkling entregó 18 traducciones completas y Glimmer INT4 entregó 20. Inkling obtuvo chrF++ 52,28 ES→EN y 43,52 EN→ES, frente a 62,56 y 54,70 de Glimmer. El cálculo incluye las respuestas truncadas como vacías. Entre respuestas completas en ambos modelos, Inkling tardó 1,78× y 2,12×, respectivamente, por la mediana de los cocientes por caso. La ejecución de Inkling en GAMESTATION cargó 46/49 capas en CUDA con contexto de 8.192. Su velocidad de generación en la prueba corta no predijo su ventaja en traducción. Glimmer conserva la ventaja en esta muestra. El conjunto sintético y el resto de las tareas de texto continúan en ejecución.


Los 40 casos sintéticos de HiDock también terminaron. Ambos modelos entregaron 40/40 y conservaron todos los literales requeridos. Inkling obtuvo chrF++ 95,62 ES→EN y 98,01 EN→ES, frente a 96,88 y 98,01 de Glimmer. El p95 de respuesta completa fue 3,00 s y 3,61 s en Inkling y 2,86 s y 2,75 s en Glimmer. En total, Inkling entregó 58 de 60 traducciones y Glimmer entregó 60 de 60. El detalle pareado queda en inkling-glimmer-translation-paired.json. El ensayo de texto pasó a las pruebas SQL.

### Inkling 2 Mini IQ4_NL en SQL

Inkling y Glimmer INT4 acertaron las mismas 30 consultas SQL de solo lectura. Inkling entregó 26 antes de 3 s, con mediana de 2,297 s y p95 de 3,500 s. Glimmer entregó 29 antes de 3 s, con mediana de 2,015 s y p95 de 2,562 s. Ambos completaron sus 30 respuestas correctas en 5 s o menos, sin errores de ejecución ni truncamientos.

### Inkling 2 Mini IQ4_NL en llamadas simuladas

Inkling terminó los 131 casos. Dio exactamente el nombre y los argumentos en las 30 llamadas esperadas, todas en menos de 3 s, sin llamadas extra. Su p95 de 1,515 s fue el menor de las seis configuraciones completas de la tabla. Se abstuvo en los diez casos sin llamada, con p95 de 2,656 s, frente a 1,375 s de Glimmer INT4. Pasó el único flujo de dos pasos en 3,344 s. Inkling merece comparación en BFCL y en convivencia con ASR antes de elegir la ruta interactiva.

### Nanbeige 3B Q4_K_M en traducción

Nanbeige entregó 59/60 traducciones, conservó los literales de los 40 casos HiDock y truncó un caso FLORES ES→EN. En los casos HiDock registró p95 de 1,265 s ES→EN y 1,641 s EN→ES frente a 2,859 s y 2,750 s de Glimmer INT4. Su chrF++ bajó de 96,88 a 83,28 ES→EN y de 98,01 a 92,19 EN→ES. El inicio a 8K cargó 45/45 capas en la RTX 4090, con 4.064 MiB de aumento entre la lectura previa y el estado listo. Este delta de arranque difiere del pico durante inferencia y el ensayo a 8 GiB sigue pendiente. Nanbeige merece evaluación para traducción breve con poca memoria y un presupuesto de latencia estricto.

### Nanbeige 3B Q4_K_M en SQL y llamadas simuladas

Nanbeige completó los 131 casos. Acertó 30/30 consultas SQL, 30/30 llamadas exactas y 10/10 abstenciones, todas en hasta 3 s. Su p95 de llamadas fue 0,938 s y el de abstenciones 1,110 s. El único flujo encadenado pasó en 1,875 s. Es la variante más rápida hasta este corte en ambas categorías de llamadas y en el SQL de la tabla. La ventana de texto tuvo 89 muestras, con un pico observado de 6.209 MiB de VRAM del equipo y 4.127 MiB sobre la lectura previa al arranque. La RAM total del equipo llegó a 18.567 MiB. El cargador informó 2.177,95 MiB de pesos y 1.408 MiB de caché KV en CUDA. Estos resultados separan un candidato rápido para tareas estructuradas de la calidad de traducción general, BFCL, programación abierta y el presupuesto simulado de 8 GiB. A continuación arrancó Nemotron Bolt en GAMESTATION.

### Nemotron Bolt E4B Q4_K_M a 8K

Terminó los 131 casos. Entregó 60/60 traducciones y conservó los 40 literales requeridos. Fue más rápido que Nanbeige en los cuatro grupos según p95 de intento. La mayor diferencia de calidad en HiDock fue ES→EN, 94,55 frente a 83,28 chrF++; en FLORES EN→ES ambos quedaron cerca de 51,2. Frente a Glimmer INT4, Bolt redujo la latencia de los cuatro grupos y obtuvo menor chrF++ en los cuatro. Acertó las 30 consultas SQL con un p95 de 1,391 s. Nanbeige sigue primero en latencia de llamadas, abstenciones y el único flujo encadenado de la suite.

La ventana terminada tuvo 60 muestras. El pico observado de VRAM del equipo fue 5.545 MiB, 3.582 MiB sobre la lectura previa, y 15.985 MiB de RAM total. Se cargaron 43/43 capas en CUDA. Bolt pasa a los ensayos de presupuesto de 8 GiB, contexto largo y concurrencia para el rol de traducción rápida y SQL.

### Qwen4 IQ2_XS en traducción a 8K

Qwen4 entregó las 60 traducciones y preservó los literales de los 40 casos HiDock. Frente a Glimmer INT4, obtuvo chrF++ 60,47 frente a 62,56 en FLORES ES→EN y 53,85 frente a 54,70 EN→ES. En HiDock, obtuvo 98,65 frente a 96,88 ES→EN y empató en 98,01 EN→ES. Los p95 HiDock fueron 2,063 s y 1,937 s, frente a 2,859 s y 2,750 s de Glimmer. Nemotron Bolt aún es más rápido en esos dos grupos, con menor chrF++. Qwen4 cargó 33/42 capas en CUDA a 8K en la RTX 4090. Este punto lo deja entre Bolt y Glimmer para traducción breve. La ronda continuó en SQL.

### Qwen4 IQ2_XS en SQL y llamadas simuladas

La puntuación estricta fue 27/30 en SQL. En coding-009 y coding-025 respondió con un bloque SQL seguido de una explicación, aunque se pedía solo la consulta. Al calificar los bloques solos de forma aislada, cada consulta coincidió con la referencia en las tres bases sintéticas. coding-022 devolvió columnas extra y falló las tres comparaciones. La puntuación oficial conserva las tres fallas. Qwen4 acertó 30/30 llamadas con p95 de 1,328 s, las diez abstenciones con p95 de 1,532 s y el único flujo de dos pasos en 2,968 s. La comparación usa herramientas simuladas y distingue exactitud de formato y semántica.

### Cierre de la ronda ampliada

La ronda ampliada cerró con nueve variantes × 131 casos de texto y siete × 60 de visión. Para Nanbeige y Bolt no hubo proyector compatible en el manifiesto. Se validaron 77 archivos en evidence-checkpoint-11. La redirección del lanzador Windows interpretaba el 0 adyacente a > como descriptor y dejó vacío queue.exit. Tras comprobar evento terminal, nueve estados de texto, siete estados de visión y conteos de IDs únicos, restauré ese marcador y corregí la redirección para las próximas salidas. La suite pública reanudó la espera existente y registró las entradas validadas de 30 casos LiveCodeBench Execution, 40 BFCL y 40 de visión.

LiveCodeBench Execution empezó con Glimmer INT4 a 8K y 53/53 capas CUDA. El corte reproducible evidence-checkpoint-12 tiene 79 archivos verificados e incluye las primeras ocho predicciones correctas, cuatro difíciles y cuatro medias, y el extracto de asignación de memoria. La captura ahora conserva también intentos y extractos de asignación por suite pública, para distinguir errores de ejecución de fallas de calidad. La muestra completa de predicción tiene 30 casos por variante y la generación de código se evalúa en otra suite.

Glimmer INT4 terminó 30/30 predicciones de LiveCodeBench Execution, sin truncamientos ni errores. Por dificultad, obtuvo 11/11 fáciles con p95 de 5,329 s, 15/15 medias con 6,218 s y 4/4 difíciles con 9,406 s. Los percentiles de grupos chicos reflejan su extremo observado. La misma selección fijada se usa para las demás variantes. Esta nota no agrega evidencia de generación de código.

La comparación pareada de LiveCodeBench Execution valida los IDs y la dificultad contra public-code/selection.json. Mide p95 y aciertos dentro del plazo sobre los mismos casos, y calcula el cociente temporal solo entre los pares correctos en ambos lados. Su control local comparó Glimmer INT4 consigo mismo y recuperó 30 pares correctos con cociente 1,0. En el primer corte compartido con Glimmer Q4_K_M ambos acertaron 8/8 y Q4_K_M tardó 2,35× en la mediana del cociente por caso. Q4_K_M aún estaba en ejecución. Reproducir con compare-public-code.py seguido del directorio extended, los dos IDs de modelo y la ruta JSON de salida.

El pareo completo terminó 30/30 para ambos Glimmer, con el mismo conjunto de IDs y sin errores ni truncamientos. Glimmer INT4 entregó 22 respuestas correctas en hasta 5 s frente a 6 de Q4_K_M. Sus p95 fueron 8,250 y 17,859 s, respectivamente. Q4_K_M tardó 2,29× en la mediana del cociente por caso. El resultado apoya INT4 sobre Q4_K_M para predicción de ejecución con esas configuraciones medidas.

En el primer corte pareado de Qwen3.6 en LiveCodeBench Execution, Glimmer INT4 acertó 7/7 mientras Qwen3.6 dejó las siete respuestas finales vacías. Los siete intentos de Qwen3.6 registraron razonamiento, agotaron exactamente los 768 tokens configurados y terminaron por longitud, sin errores de transporte. Esto reproduce en predicción de ejecución el problema de entrega observado en traducción y SQL. El corte evalúa la configuración con razonamiento y ese límite. El diagnóstico de 768 tokens sin razonamiento y 1.536 con razonamiento sigue en la cola y cubre traducción y visión.

Qwen3.6 cerró los 30 casos de LiveCodeBench Execution con 1/30 aciertos, 29 truncamientos y cero errores de ejecución. El único acierto fue fácil. Los cuatro difíciles y los quince medios truncaron. Esta configuración de 768 tokens queda descartada para predicción interactiva. La cola siguió con Gemma 4. summarize-failure-modes.cjs ahora incluye las tres suites públicas para reproducir las causas frente a las entradas crudas.

Gemma 4 Q4_K_M cerró los mismos 30 casos de LiveCodeBench Execution con 1/30 aciertos y 29 truncamientos, sin errores de ejecución. A 8K cargó 49/49 capas CUDA. Su único acierto tardó 3,062 s, insuficiente para comparar percentiles. Comparte el problema de entrega de Qwen3.6 con el límite de 768 tokens. Glimmer INT4 obtuvo 30/30 en los mismos IDs. La conclusión para Gemma se limita a esta configuración y tarea, y el siguiente modelo en ejecución es Qwen3.8.

#### Predicción de ejecución en Python

Mismos 30 casos públicos por variante. Los plazos cuentan aciertos sobre todos los casos. Se omite el p95 si solo hubo un acierto.

| Variante | Aciertos | Aciertos ≤3 s | Aciertos ≤5 s | p95 hasta una respuesta correcta |
|---|---:|---:|---:|---:|
| glimmer-int4 | 30/30 | 10/30 | 22/30 | 8.250 s |
| glimmer-q4km | 30/30 | 2/30 | 6/30 | 17.859 s |
| qwen36-q4km | 1/30 | 0/30 | 1/30 | — |
| gemma4-q4km | 1/30 | 0/30 | 1/30 | — |
| qwen38-q4kxl | 27/30 | 1/30 | 3/30 | 26.516 s |
| inkling2-iq4nl | 24/30 | 2/30 | 15/30 | 9.390 s |
| nanbeige-q4km | 21/30 | 13/30 | 20/30 | 4.609 s |
| nemotron-bolt-q4km | 13/30 | 5/30 | 13/30 | 4.046 s |
| qwen4-iq2xs | 25/30 | 12/30 | 17/30 | 9.250 s |

Qwen3.8 Q4_K_XL acertó 27/30 casos, con tres truncamientos y cero errores de ejecución. En los 27 pares correctos en ambos modelos, Qwen3.8 tardó 3,28× frente a Glimmer INT4 en la mediana del cociente por caso. Cargó 61/66 capas en CUDA a 8K. Los resultados apoyan Glimmer para esta tarea de predicción con las configuraciones medidas. Inkling 2 Mini inició después.

Inkling 2 Mini IQ4_NL obtuvo 24/30 en LiveCodeBench Execution, con seis truncamientos y cero errores de ejecución. En los 24 pares correctos en ambos modelos, Inkling tardó 1,55× frente a Glimmer INT4 en la mediana del cociente por caso. Entregó 15 respuestas correctas en hasta cinco segundos, frente a 22 de Glimmer INT4. El modelo conserva su evidencia en llamadas y visión sintéticas. La cola de predicción pasó a Nanbeige 3B.

Nanbeige 3B Q4_K_M obtuvo 21/30 en LiveCodeBench Execution. Registró siete truncamientos y dos respuestas incorrectas completas, sin errores de ejecución. Resolvió 13/30 en hasta 3 s frente a 10/30 de Glimmer INT4, pero a 5 s Glimmer ya había resuelto 22/30 frente a 20/30. Entre los 21 aciertos compartidos, Nanbeige usó 0,79× el tiempo de Glimmer en la mediana del cociente por caso. A este corte, una ruta limitada a tres segundos admite Nanbeige como candidato. Con un plazo de cinco segundos o más, Glimmer dio más respuestas correctas. El siguiente modelo es Nemotron Bolt.

Nemotron Bolt E4B Q4_K_M acertó 13/30 en LiveCodeBench Execution. En los otros 17 agotó el límite de salida durante el razonamiento y dejó vacía la respuesta final, sin errores de ejecución. Su p95 de 4,046 s toma solo los trece aciertos. Al comparar esos mismos casos con Glimmer INT4, Bolt tardó 1,28× en la mediana del cociente por caso. Nanbeige obtuvo más aciertos totales y dentro de ambos plazos. Bolt sigue entre los candidatos para SQL y traducción breve por los resultados independientes de esas tareas. Qwen4 IQ2_XS inició la última ronda de predicción.

Qwen4 IQ2_XS cerró la predicción con 25/30, cinco truncamientos y cero errores de ejecución. En los 25 casos correctos para ambos, el cociente mediano Qwen4/Glimmer INT4 fue 0,96×. Qwen4 entregó más aciertos en 3 s (12 frente a 10), pero menos en 5 s (17 frente a 22) y en total. Lectura de las nueve variantes: las dos Glimmer fueron las únicas en acertar 30/30. Glimmer INT4 lideró aciertos en 5 s, mientras Nanbeige lideró aciertos en 3 s con 13/30. La suite BFCL comenzó con Glimmer INT4 después de cerrar la predicción. El resumen público calcula los dos plazos a partir de los casos aceptados y conserva el denominador del conjunto.

#### Llamadas y abstención en BFCL v4

Glimmer INT4 completó 40/40 intentos del subconjunto BFCL v4, con 22/24 llamadas y argumentos correctos y 10/16 abstenciones correctas. De las llamadas correctas, 15 llegaron antes de 3 s y las 22 en hasta 5 s, con p95 de 4,281 s. Solo 7 de las 16 abstenciones requeridas fueron correctas en hasta 5 s. Falló por un argumento incorrecto en ambas llamadas fallidas y emitió doce llamadas simuladas en seis casos donde debía abstenerse. Todos los casos terminaron sin error de transporte ni truncamiento. Esto delimita el resultado de 30/30 llamadas y 10/10 abstenciones en los casos sintéticos de HiDock. La prueba BFCL usa esquemas y decisiones de uso más variados y no ejecuta acciones reales. Glimmer Q4_K_M arrancó después.

Glimmer Q4_K_M obtuvo 22/24 llamadas correctas, igual que INT4. Dentro de 5 s entregó 5 frente a 22 de INT4. Acertó 11/16 abstenciones frente a 10/16 de INT4, con cero antes de 5 s frente a siete de INT4. En los casos de abstención, Q4_K_M emitió 18 llamadas en cinco casos e INT4 emitió 12 en seis. La frecuencia de casos afectados y el número de llamadas muestran dos diferencias distintas. Ninguna variante sostuvo su precisión de los casos de abstención sintéticos de HiDock. El resumen público ahora reporta ambos conteos directamente desde los resultados.

| Variante | Llamadas correctas | Llamadas ≤3 s | Llamadas ≤5 s | Abstenciones correctas | Abstenciones ≤5 s | Casos con llamadas indebidas | Total llamadas indebidas |
|---|---:|---:|---:|---:|---:|---:|---:|
| glimmer-int4 | 22/24 | 15/24 | 22/24 | 10/16 | 7/16 | 6/16 | 12 |
| glimmer-q4km | 22/24 | 0/24 | 5/24 | 11/16 | 0/16 | 5/16 | 18 |
| qwen36-q4km | 17/24 | 3/24 | 10/24 | 1/16 | 0/16 | 0/16 | 0 |
| gemma4-q4km | 21/24 | 19/24 | 21/24 | 7/16 | 3/16 | 4/16 | 6 |
| qwen38-q4kxl | 20/24 | 2/24 | 13/24 | 11/16 | 0/16 | 4/16 | 15 |
| inkling2-iq4nl | 21/24 | 19/24 | 21/24 | 8/16 | 3/16 | 4/16 | 16 |
| nanbeige-q4km | 22/24 | 22/24 | 22/24 | 2/16 | 2/16 | 5/16 | 21 |
| nemotron-bolt-q4km | 22/24 | 20/24 | 22/24 | 13/16 | 13/16 | 1/16 | 1 |
| qwen4-iq2xs | 23/24 | 22/24 | 23/24 | 10/16 | 3/16 | 6/16 | 22 |

Qwen3.6 Q4_K_M acertó 18/40 en BFCL. Seis casos de llamada y quince de abstención terminaron por límite de salida, y otro caso de llamada fue incorrecto con respuesta terminada. Cero llamadas indebidas coincide con 15 abstenciones sin terminar, así que solo un caso aportó evidencia de abstención correcta. No hubo errores de ejecución. El siguiente modelo en la cola es Gemma 4.

Gemma 4 Q4_K_M obtuvo 28/40 en BFCL. En llamadas correctas dentro de tres segundos logró 19/24 frente a 15/24 de Glimmer INT4. A cinco segundos Glimmer dio 22/24 y Gemma 21/24. En abstención Gemma completó correctamente 7/16 frente a 10/16 de Glimmer INT4. Gemma emitió seis llamadas indebidas en cuatro casos y truncó seis abstenciones. Ningún intento tuvo error de ejecución. En la selección observada hasta ahora, Gemma es candidato para un plazo estricto de tres segundos cuando la aplicación ya sabe que necesita una herramienta. La evaluación continúa con Qwen3.8.

Qwen3.8 Q4_K_XL obtuvo 31/40 en BFCL, con 20/24 llamadas y 11/16 abstenciones correctas. Solo dos llamadas correctas llegaron en 3 s y trece en 5 s. Las abstenciones correctas tuvieron p95 de 26,860 s. Emitió 15 llamadas indebidas en cuatro casos y truncó dos casos de abstención. Bajo estas condiciones, no desplaza a Gemma en llamadas correctas dentro de tres segundos ni a Glimmer INT4 dentro de cinco, y su latencia al abstenerse limita la opción interactiva.

Inkling 2 Mini IQ4_NL empató a Gemma en aciertos de llamada y ambos plazos, y obtuvo p95 de 3,141 s frente a 3,453 s. Acertó una abstención más que Gemma pero propuso 16 llamadas indebidas en cuatro casos, frente a seis en cuatro casos. Esos conteos incluyen propuestas recogidas en respuestas truncadas. La comparación respalda evaluar la selección rápida de herramientas y la decisión de invocarlas con criterios separados. La cola pasó a Nanbeige 3B.

Nanbeige 3B Q4_K_M terminó BFCL con 24/40. Empató las 22 llamadas correctas de Glimmer INT4, con las 22 en hasta tres segundos y p95 de 1,578 s. En abstención, acertó solo 2/16, truncó once y propuso 21 llamadas indebidas en cinco casos. El resultado refuerza su candidatura para elegir una herramienta cuando la necesidad ya se determinó fuera del modelo. Para decidir si se debe usar una herramienta, su resultado cae por debajo de los candidatos con más aciertos de abstención. La cola pasó a Nemotron Bolt.

Nemotron Bolt E4B Q4_K_M completó BFCL con 35/40. Igualó a Nanbeige en 22/24 llamadas y entregó 20/24 en hasta tres segundos frente a 22/24 de Nanbeige. En solicitudes donde debía abstenerse, Bolt acertó 13/16 en hasta cinco segundos, truncó dos y propuso una llamada en un solo caso. Es el mejor equilibrio observado hasta este corte para una ruta que debe decidir si usar una herramienta. Queda Qwen4 en BFCL y falta comprobar Bolt bajo presupuesto de 8 GiB y con ASR concurrente.

Qwen4 IQ2_XS obtuvo 33/40 en BFCL. Su 23/24 fue el mejor total de llamadas requeridas entre los nueve modelos y empató a Nanbeige con 22/24 dentro de tres segundos. Nanbeige tuvo p95 de 1,578 s frente a 2,797 s de Qwen4. Bolt mantuvo el mejor total de la muestra (35/40) y de abstención (13/16, todas dentro de cinco segundos), con una sola llamada indebida. Qwen4 propuso 22 llamadas en seis casos donde debía abstenerse, lo que limita asignarle ambos roles a la vez. Las nueve variantes terminaron BFCL y comenzó visión pública en Glimmer INT4.

#### Lectura pública de gráficos y documentos

El pareo por ID y huella de imagen en `evidence-checkpoint-40` confirmó que Qwen4 y Qwen3.8 resolvieron en común 14 de los 20 gráficos. Qwen4 tardó aproximadamente la mitad en la mediana del cociente por caso (0,503×), acertó dos casos que Qwen3.8 falló y falló uno que Qwen3.8 acertó. En OCRBench v2, Inkling acertó los mismos 12 casos que Qwen4 y uno adicional. Para esos 12 aciertos comunes, la razón mediana de latencia Qwen4/Inkling fue 1,041×. La ventaja de Inkling para OCR en esta muestra es pequeña y la de Qwen4 en gráficos se observa en los mismos casos resueltos.

La prueba pública de visión usa 20 ChartQA y 20 OCRBench v2. Se comprobaron las 40 imágenes preparadas en GAMESTATION contra las huellas de cada caso en el manifiesto. ChartQA admite una tolerancia numérica del 5 % y OCRBench v2 exige coincidencia del texto tras normalizar espacios y mayúsculas. El conjunto OCR incluye comprensión visual, diagramas y extracción de campos. El resultado corresponde a esta muestra fijada, con formato de imagen y criterio reproducibles. Glimmer INT4 cerró ChartQA con 13/20, un acierto en hasta 5 s, p95 de 11,828 s y cero errores o truncamientos. La ejecución continuó con OCRBench v2.

Glimmer INT4 terminó OCRBench v2 con 12/20 y un p95 de 18,188 s entre aciertos. Acertó 5/5 en comprensión visual en chino, 2/5 en comprensión visual en inglés, 5/5 en preguntas sobre diagramas en inglés y 0/5 en extracción de campos clave en inglés. Cuatro aciertos llegaron en hasta cinco segundos. No hubo errores de ejecución ni truncamientos. La prueba pública completa quedó en 25/40. El analizador summarize-vision-subsets.py coteja cada ID y el hash de imagen con su caso fijado y mantiene separados los subconjuntos, cada uno de cinco casos en OCRBench v2.

Glimmer Q4_K_M empató ChartQA en 13/20 con p95 de 17,265 s frente a 11,828 s de INT4. INT4 dio un acierto en cinco segundos y Q4_K_M ninguno. El pareo de IDs y huellas confirma que ambos evaluaron las mismas 20 imágenes. Los aciertos exclusivos fueron 0 por variante. Queda OCRBench v2 de Q4_K_M.

Glimmer Q4_K_M terminó OCRBench v2 con 11/20, p95 de 21,750 s y un acierto en hasta 5 s. INT4 obtuvo 12/20, p95 de 18,188 s y cuatro dentro del plazo. Ambos acertaron 5/5 preguntas de diagramas y 0/5 de extracción de campos. La diferencia de totales por subconjunto fue comprensión visual en chino, 4/5 frente a 5/5 a favor de INT4. No hubo errores ni truncamientos. En gráficos y documentos, la evidencia pública de ambas variantes favorece INT4 para el equilibrio medido. Qwen3.6 es el siguiente modelo.

| Variante | Gráficos | Gráficos ≤5 s | p95 de gráficos | OCRBench v2 | OCRBench ≤5 s | p95 de OCRBench |
|---|---:|---:|---:|---:|---:|---:|
| glimmer-int4 | 13/20 | 1/20 | 11.828 s | 12/20 | 4/20 | 18.188 s |
| glimmer-q4km | 13/20 | 0/20 | 17.265 s | 11/20 | 1/20 | 21.750 s |
| qwen36-q4km | 13/20 | 6/20 | 7.297 s | 10/20 | 4/20 | 16.093 s |
| gemma4-q4km | 12/20 | 11/20 | 5.015 s | 9/20 | 6/20 | 8.734 s |
| qwen38-q4kxl | 15/20 | 2/20 | 13.485 s | 13/20 | 4/20 | 18.359 s |
| inkling2-iq4nl | 10/20 | 9/20 | 6.000 s | 13/20 | 10/20 | 9.985 s |
| qwen4-iq2xs | 16/20 | 14/20 | 13.500 s | 12/20 | 9/20 | 13.547 s |

Qwen3.6 Q4_K_M empató a Glimmer en 13/20 de ChartQA y dio 6 aciertos en hasta cinco segundos frente a uno de Glimmer INT4. Su p95 entre aciertos fue 7,297 s. De los siete fallos, seis terminaron sin respuesta por el presupuesto de razonamiento y uno dio una respuesta incorrecta. No hubo errores de ejecución. Establece un candidato para comparar la latencia de gráficos, sujeto a la prueba con presupuesto modificado. OCRBench v2 permanece en ejecución.

Qwen3.6 terminó OCRBench v2 con 10/20, seis truncamientos, cuatro respuestas incorrectas completas y cero errores. Logró 4/5 en diagramas y 0/5 en extracción de campos, donde tres casos truncaron y dos respondieron mal. Frente a Glimmer INT4, igualó cuatro aciertos en cinco segundos pero obtuvo dos aciertos menos en total. La prueba pública combinada cerró en 23/40, con doce truncamientos. Gemma 4 es el siguiente modelo.

Gemma 4 Q4_K_M terminó visión pública con 21/40. En gráficos dio 11/20 aciertos en hasta cinco segundos, frente a 6/20 de Qwen3.6 y 1/20 de Glimmer INT4. Su total fue 12/20 frente a 13/20 de ambos. En OCR dio 6/20 en hasta cinco segundos y 9/20 en total, con 5/5 diagramas y 0/5 campos clave. Registró nueve truncamientos, seis en gráficos y tres en campos, sin errores de ejecución. La diferencia entre resultados sintéticos y públicos limita extrapolar el 60/60 sintético. Qwen3.8 es el siguiente modelo.

Qwen3.8 Q4_K_XL obtuvo 28/40 en visión pública. Su 15/20 en ChartQA y 13/20 en OCRBench v2 son los mayores totales hasta este corte, con 6/40 aciertos en hasta cinco segundos. Dio 5/5 en diagramas y 0/5 en extracción de campos, con un truncamiento y cuatro fallos completos en ese subconjunto. Sigue como candidato para mayor exactitud fuera de un plazo de cinco segundos.

Inkling 2 Mini IQ4_NL obtuvo 23/40, con 19 respuestas correctas dentro de cinco segundos. Empató el 13/20 de Qwen3.8 en OCRBench v2 y entregó 10 aciertos dentro de cinco segundos, frente a 4 de Qwen3.8. Logró 5/5 en diagramas y 0/5 en extracción de campos. Es el candidato interactivo para OCR en esta muestra.

Qwen4 IQ2_XS empató a Qwen3.8 en exactitud combinada con 28/40 y obtuvo 23 respuestas correctas dentro de cinco segundos, frente a 19 de Inkling y 6 de Qwen3.8. En gráficos lideró en exactitud (16/20) y aciertos en cinco segundos (14/20), con una cola de latencia de 13,500 s en p95 entre aciertos. En OCRBench v2 quedó detrás de Inkling por un acierto total y un acierto en cinco segundos. Qwen4 logró 5/5 en diagramas y 0/5 en extracción de campos. Los siete modelos evaluados obtuvieron 0/5 en ese último subconjunto. Nanbeige y Nemotron Bolt quedaron fuera de visión porque las variantes instaladas carecían de proyector compatible en el manifiesto. El proceso de evaluación pública de GAMESTATION terminó con código 0 y se verificaron 128 archivos de evidencia en `evidence-checkpoint-40`.

## VoxCPM2 para salida hablada

Categoría **TTS**. Uso en Next: lectura local en español de respuestas del
asistente y resúmenes. VoxCPM2 recibe texto y genera voz. OpenBMB publica
2.000 millones de parámetros, 30 idiomas, salida a 48 kHz y licencia
Apache 2.0 para código y pesos. El RTF publicado para la RTX 4090 es de
aproximadamente 0,3 con el ejecutor de referencia y 0,13 con aceleración.
OpenBMB estima 8 GB de VRAM y publica 3,80 % de error de reconocimiento
sobre voz sintetizada en español en CV3-eval. Esta es una medida de
inteligibilidad de salida TTS bajo el protocolo del autor.
[Repositorio y documentación oficial](https://github.com/OpenBMB/VoxCPM#-performance).

Estado del puntaje en Next **Sin medir**. Comparar la voz predeterminada
con el sintetizador actual, usando el mismo conjunto de párrafos en
español con nombres, siglas, cifras y cambios de idioma. Registrar
inteligibilidad, errores de pronunciación, primer fragmento de audio en
frío y caliente, RTF y pico de VRAM. Conservar la configuración y
revisión exactas de cada ejecutor. La variante VoxCPM 1.5 queda como
referencia de menor memoria para inglés y chino, sus idiomas publicados.
[Ficha de VoxCPM 1.5](https://huggingface.co/openbmb/VoxCPM1.5).
