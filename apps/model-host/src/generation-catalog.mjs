const SPEED_FILES = [
  ['Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf', 12954108000,
    'e26fdebdf2c17325c33a98760aabfa2f3f5e4ebcca2097b8b9c89f03ff2e4839'],
  ['Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00002-of-00002.gguf', 11520258240,
    '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4'],
]
const PRECISION_FILES = [
  ['Muse-Glimmer-1.5-30B-abliterated-INT4-Q4_K.gguf', 15686273440,
    '2fee3a36c36d6365262601ea786c433ed03e3e5f2a3c3858e5f1276da61d85a3'],
]

export const BENCHMARK_RUNTIME_COMMIT = 'b4db4ebf8'
const GENERATION_PROFILES = {
  speed: {
    model: 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF',
    modelVersion: 'f0341d188c5a9b7b1189705216afc071a94646c7:UD-IQ2_XS:llama-b4db4ebf8',
    directory: 'qwen4-iq2xs',
    files: SPEED_FILES,
    cudaLayers: 42,
  },
  precision: {
    model: 'mrfakename/Muse-Glimmer-1.5-30B-abliterated-GGUF',
    modelVersion: '765cb7ae2727d12af19b7b1ab97ff3bab1cf8e64:INT4-Q4_K:llama-b4db4ebf8',
    directory: 'glimmer-int4',
    files: PRECISION_FILES,
    cudaLayers: 53,
    lowReasoning: true,
  },
}

export const GENERATION_PROFILE_IDS = Object.freeze(Object.keys(GENERATION_PROFILES))

export function benchmarkGenerationProfile(profile) {
  return Object.hasOwn(GENERATION_PROFILES, profile) ? GENERATION_PROFILES[profile] : undefined
}
