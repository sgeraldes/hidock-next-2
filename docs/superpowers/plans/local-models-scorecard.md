# Puntajes por modelo y uso en Next

RTX 4090 de GAMESTATION. Puntajes locales de las variantes y revisiones medidas. Cada fracción corresponde a un conjunto distinto. No se promedian porcentajes de tareas diferentes. — significa sin medición utilizable en esa celda. Las categorías son candidaturas, sujetas a los límites descritos en el informe.

| Variante | Categoría y uso | Ejecución Python | Generación de código | BFCL llamada | BFCL abstención | ChartQA | OCRBench | FLORES ES→EN / EN→ES chrF++ | Decode t/s |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| glimmer-int4 | Precisión para código y español | 30/30 | — | 22/24 | 10/16 | 13/20 | 12/20 | 62.56 / 54.70 | 45.42 |
| glimmer-q4km | Referencia de cuantización de Glimmer | 30/30 | — | 22/24 | 11/16 | 13/20 | 11/20 | 61.57 / 53.25 | 41.87 |
| qwen36-q4km | Visión con colocación híbrida explícita | 1/30 | — | 17/24 | 1/16 | 13/20 | 10/20 | 0.00 / 0.00 | 75.39 |
| gemma4-q4km | Visión y SQL con menor memoria | 1/30 | — | 21/24 | 7/16 | 12/20 | 9/20 | 21.44 / 10.27 | 84.41 |
| qwen38-q4kxl | Visión para OCR y gráficos | 27/30 | — | 20/24 | 11/16 | 15/20 | 13/20 | 52.73 / — | 41.98 |
| inkling2-iq4nl | OCR interactivo | 24/30 | — | 21/24 | 8/16 | 10/20 | 13/20 | — | 107.76 |
| nanbeige-q4km | Texto ligero | 21/30 | — | 22/24 | 2/16 | — | — | — | 154.24 |
| nemotron-bolt-q4km | Llamadas simuladas a herramientas con menor memoria | 13/30 | — | 22/24 | 13/16 | — | — | — | 170.38 |
| qwen4-iq2xs | Generación rápida y análisis de gráficos | 25/30 | — | 23/24 | 10/16 | 16/20 | 12/20 | — | 138.22 |

FLORES: 10 casos por dirección. Decode: 128 tokens, tres repeticiones. Qwen3.6 utiliza el rerun con 32/41 capas GPU. Las tareas de código y BFCL son offline y las llamadas son simuladas. Confirmar el alcance y los errores por fila en los artefactos.

## Evidencia

- Artefactos: `.diagnostics/glimmer15/analysis/public-progress.json`, `translation-progress.json`, `throughput-summary.json`, `resources-checkpoint-40.json` y `vram-profiles-checkpoint-40.json`.
- [Informe completo](local-models-overnight-report.md) y [selección por Intelligence Index y adaptadores](local-models-intelligence-index-and-adapters.md).
- [Artificial Analysis v5.1](https://artificialanalysis.ai/articles/artificial-analysis-intelligence-index-v5-1) prioriza familias con su configuración publicada. Las notas de las variantes locales se muestran arriba con sus propias métricas.
