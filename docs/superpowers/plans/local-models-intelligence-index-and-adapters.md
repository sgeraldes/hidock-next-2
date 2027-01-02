# Modelos locales habilitados y especialización en inferencia

## Selección

Usar Artificial Analysis Intelligence Index v5.1 para priorizar familias. La nota se atribuye al modelo original y al esfuerzo evaluado por Artificial Analysis; la calidad, latencia y uso de memoria de un derivado abliterado se miden aparte. Preferir GGUF modificado con origen y revisión verificables. Base oficial solo para evaluar una ventaja de velocidad que justifique la excepción; usar mediciones ya disponibles primero.

| Familia | Prioridad | Evidencia y restricción |
|---|---|---|
| Muse Glimmer 1.5 30B | 4090 | 31 en AA v5.1; variantes abliteradas INT4 y Q4_K_M verificadas. Q6 y Q8 requieren medir reparto GPU/RAM. |
| Qwen4 35B-A3B | 4090 + RAM | 24 en AA v5.1; GGUF abliterado disponible, la cuantización completa citada pesa 36 GB. Registrar embeddings en RAM, compatibilidad y offload. |
| Inkling 2 Mini | 4090 | GGUF abliterado mrfakename confirmado. Verificar compatibilidad del GGUF con el runtime y distinguir medidas de AA en DGX de medidas propias en 4090. |
| Qwen3.8 27B | 4090 | GGUF abliterado mrfakename confirmado. Comparar con Inkling y Glimmer. |
| Qwen3.6 35B-A3B | 4090 + RAM si hace falta | Huihui abliterado. Conservar revisión y registrar capas CUDA reales. |
| Gemma 4 12B | 12–16 GB candidatos | igorls Heretic Q4_K_M, aproximadamente 7.4 GB solo pesos. |
| Nanbeige4.3 3B / Nemotron 3.5 Bolt E4B | equipos chicos | Derivados abliterados publicados. Validar runtime, cuantización y memoria antes de declarar compatibilidad. |
| Ling 3.2 Flash | referencia | 29 en AA. El GGUF abliterado localizado pesa 189.4 GB y requiere aceptar acceso. Excede el perfil GAMESTATION. |
| Solar Mini 4.5 | referencia | Artificial Analysis registra pesos no disponibles. |
| DeepSeek V4.1 Flash / Ergo | referencia | Los checkpoints completos exceden el perfil GAMESTATION. |

Referencias: https://artificialanalysis.ai/changelog?date=2026-12-15 ; https://artificialanalysis.ai/models/releases ; https://huggingface.co/mrfakename/Inkling-2-Mini-abliterated-GGUF ; https://huggingface.co/mrfakename/Qwen3.8-27B-abliterated-GGUF ; https://huggingface.co/orcarouter/Ling-3.2-flash-abliterated-GGUF ; https://artificialanalysis.ai/models/creators/upstage

Usar AA-AgentPerf-Local como prueba adicional de velocidad en cargas de agentes reproducidas. Evalúa latencia y throughput, no calidad. Mantener casos sintéticos verificables para calidad. https://github.com/ArtificialAnalysis/aa-agentperf-local

## Qué puede ser el archivo de 32 KB

Candidato por mecanismo: activation steering o ReFT. El trabajo Activation Steering Is a Data Problem (4 dic. 2026) añade vectores precomputados a las activaciones en inferencia, con pesos congelados. llama.cpp tiene control vectors GGUF; comprobar soporte en cada arquitectura. Un vector FP32 de dimensión 8192 ocupa 32768 bytes antes de metadatos. No establece un tamaño típico ni identifica el anuncio.

Coincidencia exacta de tamaño: un ejemplo de soft prompt de marzo usa 8 tokens virtuales con 1024 valores FP32 cada uno (32 KiB). Modifica la entrada, no una capa intermedia, y la fecha no encaja.

Coincidencia reciente: Qwen4 Pi harness adapter de Hugging Face (18 dic. 2026). Usa LoRA sobre el modelo base congelado. La publicación muestra menos tokens por intento resuelto para tareas de código; no es evidencia de un archivo de 32 KB.

LARA añade adaptadores al flujo residual y permite componerlos en inferencia. Su repositorio describe ficheros de varios MB, no 32 KB. ReFT/LoReFT aprende intervenciones sobre representaciones internas con el modelo congelado; es un antecedente de 2024.

Fuentes: https://arxiv.org/abs/2612.08429 ; https://github.com/ggml-org/llama.cpp/blob/master/tools/cli/README.md ; https://arxiv.org/abs/2404.03592 ; https://github.com/pfekin/LARA ; https://huggingface.co/blog/qwen4-harness-adapters ; https://orchestrator.dev/blog/2026-03-30-prompt-tuning/

## Hallazgo reciente y ejecución

Cudecnik Steering Matrix para Basalt/Strata es la coincidencia publicada más cercana: vectores GGUF que alteran activaciones durante inferencia, escalables y sin reescribir el GGUF base. El proyecto reporta que para Qwen4 solo la verbosidad quedó confirmada entre los cinco ejes de comportamiento en las tareas reservadas. Su configuración exacta requiere hooks del motor. El conjunto no confirma un archivo de 32 KB. https://huggingface.co/Cudecnik/steering-matrix y https://huggingface.co/Cudecnik/Qwen4-35B-A3B-steering-matrix

La tarea Windows Codex-HiDock-Overnight-ModelBench-20261219 inició en GAMESTATION a las 04:28:27 UTC con ocho variantes abliteradas. Manifest local .diagnostics/glimmer15/overnight/manifest.json; eventos en el directorio overnight de staging remoto. No se relanza la variante oficial.

### Seguimiento de la pista de 32 ms

El apéndice de [Serving Soft Prompts vs. LoRA](https://changyiyang.github.io/soft-prompt-serving/) muestra 40,3 → 71,8 ms de tiempo mediano al primer token (31,5 ms adicionales) en una condición con finalización natural. En una sola solicitud y longitudes fijas fue 19,9 → 39,1 ms al primer token y 3,78 → 3,80 ms por token decodificado. Qwen3-8B sobre NVIDIA B300 y SGLang con un soft prompt de 256 posiciones. No se trata de un resultado de Basalt ni de un tamaño de archivo.

La publicación académica [Composable Soft-Prompt Distillation of RL Experts](https://arxiv.org/abs/2611.27376) aporta un caso concreto de especialización en código, matemática y tareas de agentes: condensa expertos en prefijos aprendidos por separado sobre un modelo congelado. No confirma la noticia exacta de la última semana ni una intervención en una capa intermedia.

### CompactSkills, la coincidencia más cercana

[CompactSkills](https://arxiv.org/abs/2612.07134), publicado el 4 de diciembre de 2026, representa una habilidad con 32 vectores continuos reutilizables. Los módulos entrenados de atención cruzada leen esos vectores e intervienen en estados internos durante la inferencia, con los pesos del modelo base congelados. Requiere los módulos compartidos entrenados por el método. El artículo reporta 32 vectores y una compresión media de texto cercana a 50×; no acredita un archivo de 32 KB ni un artefacto que pueda cargarse directamente en el llama.cpp de GAMESTATION.

En la [tabla 8 del paper](https://arxiv.org/html/2612.07134v1#A2), Qwen3.5-9B sobre seis conjuntos registró entre 9,81 y 28,52 ms adicionales de tiempo medio hasta el primer token frente al modelo sin habilidad. SearchQA fue el mayor aumento, de 189,09 a 217,61 ms, y el uso de la habilidad en texto dio 326,89 ms. Se trata de TTFT medio en 1.000 repeticiones por condición, no de latencia total ni una medición de GAMESTATION. La publicación es anterior a la ventana aproximada indicada, aunque reapareció en reseñas posteriores.

CompactSkills combina las pistas de una intervención interna, tamaño compacto, pesos congelados y un coste cercano a 30 ms. La medición de 31,5 ms de Soft Prompt Without Regret se aproxima más a la cifra recordada, con una intervención distinta al comienzo del contexto. El candidato ASA de unos 20 KB coincide en mecanismo, pero [fue retirado por discrepancias sobre sus resultados](https://arxiv.org/abs/2602.04935), por lo cual queda fuera de la recomendación.

### Verificación de familias y cobertura, 20 de diciembre

| Familia original | Referencia externa | Tratamiento local |
|---|---|---|
| Muse Glimmer 1.5 | 31 en v5.1 con xhigh. [AA](https://artificialanalysis.ai/es/articles/meta-muse-glimmer-1-5) | INT4 y Q4_K_M abliterados, con esfuerzo low en la ronda comparativa. |
| Qwen4 35B A3B | 24 con xhigh y 14 sin razonamiento. [AA](https://artificialanalysis.ai/models/qwen4-35b-a3b) | IQ2_XS abliterado, contabilizando CPU y GPU. |
| Qwen3.8 27B | 20 con xhigh, 18 medium, 16 low y 10 sin razonamiento en la ficha consultada. [AA](https://artificialanalysis.ai/models/qwen3-8-27b) | Q4_K_XL abliterado con el comportamiento de la plantilla en la ronda local. |
| Inkling 2 Mini | 19 en la ficha consultada, 20 en la nota de lanzamiento. [Ficha](https://artificialanalysis.ai/models/inkling-2-mini) · [Lanzamiento](https://artificialanalysis.ai/articles/inkling-2-mini) | IQ4_NL abliterado, candidato por velocidad y perfil de recursos. |
| Nanbeige4.3-3B | 15 en el anuncio del 9 de diciembre. [AA](https://artificialanalysis.ai/articles/nanbeige4-3-3b-is-the-highest-scoring-open-weights-model-under-20b-total-parameters/) | Q4_K_M modificado. La cifra corresponde a esta familia de 3B y no a la de 33B. |
| Qwen3.6 35B A3B, Gemma 4 12B, Nemotron Bolt E4B | Las fichas consultadas indican N/A para el índice compuesto. [Qwen](https://artificialanalysis.ai/models/qwen3-6-35b-a3b) · [Gemma](https://artificialanalysis.ai/models/gemma-4-12b) · [Bolt](https://artificialanalysis.ai/models/nemotron-3-5-bolt-e4b-q4km) | Comparadores por desempeño local, continuidad y hardware. |
| Nanbeige4.3-33B | 20 en la publicación de lanzamiento. [AA](https://artificialanalysis.ai/ja/articles/nanbeige-has-released-nanbeige4-3-33b-scoring-20-on-the-intelligence-index) | Q4_K_M Heretic de 20,05 GB admitido en la ampliación. [Pesos](https://huggingface.co/Luni/Nanbeige-4.3-33B-Heretic-GGUF) |
| K2 Horizon 32B y MoVA 36B | Progress Index disponible en tabla, sin valor de Intelligence Index recuperado. [AA](https://artificialanalysis.ai/models/open-source/small) | Q4_K_M Heretic de 21,08 y 22,37 GB. El soporte upstream se integró y falta comprobar las variantes exactas en la 4090. [32B](https://huggingface.co/mradermacher/K2-Horizon-32B-heretic-GGUF) · [MoVA](https://huggingface.co/mradermacher/K2-Horizon-MoVA-36B-A4B-heretic-GGUF) · [Cambio de llama.cpp](https://github.com/ggml-org/llama.cpp/pull/29535) |

DeepSeek V4.1 Flash 1214 publica pesos bajo MIT. La variante IQ2_XXS revisada registra 346,6 GiB en disco y 152,1 GiB de pesos en RAM+VRAM, con las tablas Engram aparte. GAMESTATION tenía 162,1 GiB libres en C: y unos 86 GiB visibles de RAM+VRAM combinadas antes de reservar procesos y buffers. Amazon Ergo publica pesos con licencia propia; el GGUF MXFP4 de ggml-org ocupa unos 622 GB. Ambos quedan como referencias de otra clase de equipo. [Pesos de DeepSeek](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214) · [Cuantización de DeepSeek](https://huggingface.co/prometheusAIR/DeepSeek-V4.1-Flash-1214-GGUF) · [Ergo GGUF](https://huggingface.co/ggml-org/Ergo-GGUF)

Se registró una tarea que espera a que terminen las corridas anteriores y después evalúa en GAMESTATION los 131 casos de texto de la ronda original para los tres candidatos de Nanbeige/K2. Metadatos y revisiones exactas en additional-candidates.json. El manifiesto fija aproximadamente 63,5 GB adicionales; antes de registrar la tarea C: informaba 174,05 GB libres. La descarga propia verifica tamaño y SHA-256 antes de cargar cada archivo.

## Pista aclarada: archivo de especialización pequeño y actuación interna

La cifra aproximada de decenas de KB describe el archivo, no la latencia. La comparación relevante es una intervención con almacenamiento marginal, pesos base congelados y preservación comprobada de capacidades ajenas al objetivo.

**Weightless / GGUF Layer Projection (GLP) es la coincidencia más fuerte con el caso de abliteration en memoria.** La página tiene el diagrama de dos caminos entre bloques fijos, con una intervención sobre activaciones. La demo publicada indica 225 KB para Qwen3 1.7B y el catálogo lista 96 KB para Gemma 3 1B. El proyecto publicó una actualización de GLP el 16 de diciembre de 2026. La demo oficial usa WebAssembly, con WebGPU y alternativa CPU, por lo que el mecanismo no depende de Linux. La evidencia no confirma el artículo exacto que se vio ni una implementación Windows nativa para nuestros modelos. La documentación del propio proyecto registra una regresión de llamadas automáticas a herramientas para una configuración de DeepSeek. [Diagrama y catálogo](https://weightle.ss/) · [Publicaciones y fechas](https://weightle.ss/blog/) · [Especificación y regresión](https://github.com/msuiche/weightless/blob/main/docs/spec/GLP.md).

**ECS** es la mejor coincidencia reciente si lo que se vio fue un paper académico y un diagrama de corrección localizada. Publicado el 11 de diciembre, su Figura 1 muestra una corrección en una capa intermedia del modelo congelado. Guarda centros y direcciones de unos pocos grupos de error. El apéndice describe dos RTX 4090 y no establece tamaño de archivo, coste medido de latencia ni limitación a Linux. [Paper, Figura 1 y Apéndice E](https://arxiv.org/html/2612.17915v1).

También quedan preservados **Latent Harness**, cuyo operador actúa entre bloques y cuyo adaptador más chico de la Tabla 3 equivale a 1 MiB de tensores BF16; **On Potentiality and Actuality Of Foundation Models**, que estudia un vector entrenado por capa y compara calidad con LoRA; **SkillMem**, que reporta 9,6 KB por habilidad más un lector compartido; y **Function Vectors**, que demuestra una representación vectorial de funciones entrada-salida. Mecanismo, bytes de archivo, coste residente y calidad fuera de objetivo se deben comprobar separadamente. [Latent Harness](https://arxiv.org/html/2611.01415v1) · [On Potentiality and Actuality](https://arxiv.org/html/2611.32991v1) · [SkillMem](https://arxiv.org/abs/2610.37935) · [Function Vectors](https://arxiv.org/abs/2310.15213).
