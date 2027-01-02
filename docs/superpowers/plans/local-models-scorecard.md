# Puntajes por modelo y uso en Next

RTX 4090 de GAMESTATION. Puntajes locales de las variantes y revisiones medidas. Cada fracción corresponde a un conjunto distinto. No se promedian porcentajes de tareas diferentes. — significa sin medición utilizable en esa celda. Las categorías son candidaturas, sujetas a los límites descritos en el informe.

| Variante | Categoría y uso | Ejecución Python | Generación de código | BFCL llamada | BFCL abstención | ChartQA | OCRBench | FLORES ES→EN / EN→ES chrF++ | Decode t/s |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| glimmer-int4 | Precisión para código y español | 30/30 | 19/30 | 22/24 | 10/16 | 13/20 | 12/20 | 62.56 / 54.70 | 45.42 |
| glimmer-q4km | Referencia de cuantización de Glimmer | 30/30 | 21/30 | 22/24 | 11/16 | 13/20 | 11/20 | 61.57 / 53.25 | 41.87 |
| qwen36-q4km | Visión con colocación híbrida explícita | 1/30 | 0/30 | 17/24 | 1/16 | 13/20 | 10/20 | 0.00 / 0.00 | 75.39 |
| gemma4-q4km | Visión y SQL con menor memoria | 1/30 | 0/30 | 21/24 | 7/16 | 12/20 | 9/20 | 21.44 / 10.27 | 84.41 |
| qwen38-q4kxl | Visión para OCR y gráficos | 27/30 | 10/30 | 20/24 | 11/16 | 15/20 | 13/20 | 46.83 / 47.97 | 41.98 |
| inkling2-iq4nl | OCR interactivo | 24/30 | 12/30 | 21/24 | 8/16 | 10/20 | 13/20 | 52.28 / 43.52 | 107.76 |
| nanbeige-q4km | Texto ligero | 21/30 | 11/30 | 22/24 | 2/16 | — | — | 50.74 / 51.25 | 154.24 |
| nemotron-bolt-q4km | Llamadas simuladas a herramientas con menor memoria | 13/30 | 8/30 | 22/24 | 13/16 | — | — | 59.49 / 51.21 | 170.38 |
| qwen4-iq2xs | Generación rápida y análisis de gráficos | 25/30 | 12/30 | 23/24 | 10/16 | 16/20 | 12/20 | 60.47 / 53.85 | 138.22 |

FLORES: 10 casos por dirección. chrF++ incluye cada intento, con hipótesis vacía para respuestas truncadas o fallidas. Decode: 128 tokens, tres repeticiones. Qwen3.6 utiliza el rerun con 32/41 capas GPU. Las tareas de código y BFCL son offline y las llamadas son simuladas. Confirmar el alcance y los errores por fila en los artefactos.

Generación de código: un intento por problema y 81 ejemplos públicos. Glimmer INT4 completó la primera tanda con 19/30 problemas, 53/81 ejemplos y p95 de 41,75 s sobre los 19 aciertos. Glimmer Q4_K_M logró 21/30, 58/81 ejemplos y p95 de 81,14 s. En los 18 problemas que ambos resolvieron, Q4_K_M tardó 2,17× en la mediana pareada. Qwen3.6 y Gemma 4 obtuvieron 0/30 cada uno, con 30 truncamientos por variante bajo la configuración de referencia. Qwen3.8 completó 10/30 y 27/81 ejemplos, con diez vencimientos y diez truncamientos. Su p95 entre aciertos fue 78,42 s. Inkling 2 Mini completó 12/30 y 32/81 ejemplos, con 18 truncamientos y p95 de 14,41 s entre aciertos. Nanbeige 3B completó 11/30 y 29/81 ejemplos, con 19 truncamientos y p95 de 12,22 s entre aciertos. Nemotron Bolt completó 8/30 y 20/81 ejemplos, con 22 truncamientos y p95 de 10,02 s entre aciertos. En los siete aciertos comunes con Glimmer INT4 su tiempo mediano por caso fue 1,47×. Qwen4 IQ2_XS completó 12/30 y 33/81 ejemplos, con 16 truncamientos, dos respuestas incorrectas y p95 de 29,42 s entre aciertos. En los diez aciertos comunes con Glimmer INT4, su razón de latencia mediana fue 0,80. Las nueve variantes completaron los 30 casos.

## Calidad de generación de Python por dificultad

| Variante | Fácil | Intermedia | Difícil | Truncados | Errores de captura | p95 de aciertos (s) |
|---|---:|---:|---:|---:|---:|---:|
| gemma4-q4km | 0/10 | 0/10 | 0/10 | 30 | 0 | — |
| glimmer-int4 | 9/10 | 7/10 | 3/10 | 7 | 0 | 41.75 |
| glimmer-q4km | 9/10 | 8/10 | 4/10 | 7 | 0 | 81.14 |
| qwen36-q4km | 0/10 | 0/10 | 0/10 | 30 | 0 | — |
| qwen38-q4kxl | 10/10 | 0/10 | 0/10 | 10 | 10 | 78.42 |
| inkling2-iq4nl | 9/10 | 3/10 | 0/10 | 18 | 0 | 14.41 |
| nanbeige-q4km | 9/10 | 2/10 | 0/10 | 19 | 0 | 12.22 |
| nemotron-bolt-q4km | 8/10 | 0/10 | 0/10 | 22 | 0 | 10.02 |
| qwen4-iq2xs | 8/10 | 4/10 | 0/10 | 16 | 0 | 29.42 |

La latencia se calcula sobre los problemas aprobados. Los errores de
captura incluyen solicitudes que agotaron la espera. La calificación usa
solo ejemplos públicos y requiere aprobar todos los ejemplos del problema.

## Tareas de texto y herramientas de Next

| Variante | SQL | p95 de SQL correcto (s) | Llamadas requeridas | Abstenciones correctas | Flujo encadenado |
|---|---:|---:|---:|---:|---:|
| glimmer-int4 | 30/30 | 2.56 | 30/30 | 10/10 | 1/1 |
| glimmer-q4km | 30/30 | 6.08 | 30/30 | 10/10 | 1/1 |
| qwen36-q4km | 8/30 | 10.52 | 21/30 | 4/10 | 1/1 |
| gemma4-q4km | 28/30 | 4.36 | 30/30 | 10/10 | 1/1 |
| qwen38-q4kxl | 30/30 | 9.08 | 30/30 | 10/10 | 1/1 |
| inkling2-iq4nl | 30/30 | 3.50 | 30/30 | 10/10 | 1/1 |
| nanbeige-q4km | 30/30 | 2.52 | 30/30 | 10/10 | 1/1 |
| nemotron-bolt-q4km | 30/30 | 1.39 | 30/30 | 10/10 | 1/1 |
| qwen4-iq2xs | 27/30 | 2.19 | 30/30 | 10/10 | 1/1 |

Casos sintéticos con salidas esperadas. Se mide el nombre y los argumentos
de la herramienta. Cada hilera tiene un solo flujo encadenado, por lo que
su puntaje corresponde a un chequeo funcional de alcance acotado.

## Traducción de textos de Next en español e inglés

| Variante | chrF++ ES→EN / EN→ES | Casos que conservan todos los literales | p95 del intento ES→EN / EN→ES (s) |
|---|---:|---:|---:|
| glimmer-int4 | 96.88 / 98.01 | 40/40 | 2.86 / 2.75 |
| glimmer-q4km | 97.77 / 98.01 | 40/40 | 4.77 / 5.64 |
| qwen36-q4km | 27.78 / 31.25 | 11/40 | 11.27 / 11.27 |
| gemma4-q4km | 97.77 / 97.79 | 40/40 | 3.69 / 4.53 |
| qwen38-q4kxl | 97.77 / 99.00 | 40/40 | 8.66 / 9.63 |
| inkling2-iq4nl | 95.62 / 98.01 | 40/40 | 3.00 / 3.61 |
| nanbeige-q4km | 83.28 / 92.19 | 40/40 | 1.26 / 1.64 |
| nemotron-bolt-q4km | 94.55 / 97.20 | 40/40 | 0.91 / 1.42 |
| qwen4-iq2xs | 98.65 / 98.01 | 40/40 | 2.06 / 1.94 |

Veinte casos sintéticos por dirección. Los literales incluyen identificadores
y términos que la traducción debía preservar. El p95 incluye todos los
intentos. El banco FLORES de la tabla superior mide texto general.

## Streaming con el modelo ya cargado

| Variante | Mediana hasta primer texto (ms) | Mediana decode (tokens/s) | Pico VRAM adicional (MiB) | Prompts |
|---|---:|---:|---:|---:|
| glimmer-int4 | 98.47 | 46.83 | 14.882 | 6 |
| qwen4-iq2xs | 138.83 | 125.13 | 12.276 | 6 |

Mismos seis prompts para ambas variantes. La latencia al primer texto
mide una señal visible. El cuadro de aciertos en cinco segundos mide la
respuesta correcta completa. Las métricas provienen de pruebas distintas.

## Aciertos entregados en cinco segundos

| Variante | BFCL llamadas | BFCL abstenciones | ChartQA | OCRBench v2 |
|---|---:|---:|---:|---:|
| glimmer-int4 | 22/24 | 7/16 | 1/20 | 4/20 |
| glimmer-q4km | 5/24 | 0/16 | 0/20 | 1/20 |
| qwen36-q4km | 10/24 | 0/16 | 6/20 | 4/20 |
| gemma4-q4km | 21/24 | 3/16 | 11/20 | 6/20 |
| qwen38-q4kxl | 13/24 | 0/16 | 2/20 | 4/20 |
| inkling2-iq4nl | 21/24 | 3/16 | 9/20 | 10/20 |
| nanbeige-q4km | 22/24 | 2/16 | — | — |
| nemotron-bolt-q4km | 22/24 | 13/16 | — | — |
| qwen4-iq2xs | 23/24 | 3/16 | 14/20 | 9/20 |

El denominador incluye fallos y truncamientos de la tarea. Cuando la ruta de visión carece de proyector compatible, figura —. La medición corresponde al momento en que llegó la respuesta correcta completa.

## Recursos de texto a 8K en GAMESTATION

| Variante | Capas CUDA | Pico VRAM adicional (MiB) | Pico RAM total del equipo (MiB) |
|---|---:|---:|---:|
| glimmer-int4 | 53/53 | 15.004 | 40.344 |
| glimmer-q4km | 48/53 | 14.790 | 41.538 |
| qwen36-q4km | 32/41 | 16.350 | 48.402 |
| gemma4-q4km | 49/49 | 8.162 | 41.106 |
| qwen38-q4kxl | 61/66 | 16.341 | 33.156 |
| inkling2-iq4nl | 46/49 | 16.249 | 37.094 |
| nanbeige-q4km | 45/45 | 4.127 | 18.567 |
| nemotron-bolt-q4km | 43/43 | 3.582 | 15.985 |
| qwen4-iq2xs | 33/42 | 10.289 | 32.206 |

Las cifras usan ventanas de telemetría completas. La RAM total incluye procesos del equipo. Las capas CUDA describen la colocación observada. El informe registra también los buffers de pesos mapeados en CPU.

## Contexto largo durante ASR en GAMESTATION

| Variante | LLM a 32K junto al ASR | ASR solo / junto al LLM 32K | VRAM total 8K / 32K | Capas CUDA |
|---|---:|---:|---:|---:|
| glimmer-int4 | 11.198 s | 7.090 / 17.117 s | 17.925 / 18.261 MiB | 53/53 |
| qwen4-iq2xs | 15.175 s | 6.981 / 11.479 s | 13.358 / 13.868 MiB | 33/42 |
| gemma4-q4km | 8.222 s | 6.930 / 13.951 s | 11.412 / 11.820 MiB | 49/49 |
| inkling2-iq4nl | 19.692 s | 7.051 / 12.901 s | 19.258 / 19.971 MiB | 46/49 |
| nemotron-bolt-q4km | 3.415 s | 7.045 / 9.108 s | 6.824 / 7.232 MiB | 43/43 |

Un caso de recuperación por longitud. Los cinco modelos acertaron la clave y el control ASR validó tres frases. Las duraciones de concurrencia difieren. Para producción, considerar la duración y el puntaje de calidad de la tarea objetivo. Los perfiles 8/12/16 GiB son proyecciones para otros equipos.

### Configuración según la tarea

| Variante y modo | Uso candidato | Evidencia del diagnóstico |
|---|---|---|
| Qwen3.6 Q4_K_M, sin razonamiento, 768 tokens | Traducción rápida | 60/60 entregadas. FLORES ES→EN / EN→ES 58,12 / 51,87 chrF++. |
| Qwen3.6 Q4_K_M, con razonamiento, 1.536 tokens | Visión | 13/13 aciertos en el subconjunto de diagnóstico. Con razonamiento desactivado y 768 tokens, 4/13. |
| Nemotron Bolt Q4_K_M, 8 GiB simulados | Herramientas con poca VRAM | 4/4 en el subconjunto de perfil, 3.574 MiB de pico incremental. BFCL completo en la tabla principal. |
| Nanbeige 3B Q4_K_M, 8 GiB simulados | Texto ligero | 12/12 intentos completados, 4.074 MiB de pico incremental. |
| Gemma 4 Q4_K_M, 12 GiB simulados | SQL y herramientas | 4/4 por tarea en el subconjunto de perfil, 8.162 MiB de pico incremental. |

### Síntesis de voz

**VoxCPM2** · Lectura local de respuestas y resúmenes en español. Puntaje Next **sin medir**. Referencia pública de OpenBMB en español: 3,80 % de error sobre voz sintetizada en CV3-eval. Criterios locales: inteligibilidad, pronunciación, primer fragmento de audio, RTF y VRAM. [Ficha en el informe](local-models-overnight-report.md#voxcpm2-para-salida-hablada).

## Referencia oficial ya medida

La referencia oficial Meta Muse Glimmer INT4 alcanzó 45,79 tokens/s en
el microbenchmark de decode. El Glimmer INT4 abliterado alcanzó 45,42
tokens/s, con el mismo pico observado de 19.084 MiB. La diferencia
de velocidad fue de 0,8% en esa prueba y no cambia la elección del
perfil abliterado. Se conserva la copia oficial verificada en
WORKSTATION para reproducir la referencia.

## Evidencia

- Artefactos: `.diagnostics/glimmer15/analysis/public-progress.json`, `translations-checkpoint-11.json`, `throughput-summary.json`, `resources-checkpoint-40.json` y `vram-profiles-checkpoint-40.json`.
- [Informe completo](local-models-overnight-report.md) y [selección por Intelligence Index y adaptadores](local-models-intelligence-index-and-adapters.md).
- [Artificial Analysis v5.1](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5-1) prioriza familias con su configuración publicada. Las notas de las variantes locales se muestran arriba con sus propias métricas.
