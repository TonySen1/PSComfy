const BUILTIN_PRESETS = [
  {
    id: 'builtin-inpaint',
    name: '标准局部重绘（内置）',
    builtin: true,
    graph: {
      '1': {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: '__AUTO__' },
        _meta: { title: '模型加载器' }
      },
      '2': {
        class_type: 'LoadImage',
        inputs: { image: '' },
        _meta: { title: 'PS_IMAGE' }
      },
      '3': {
        class_type: 'LoadImageMask',
        inputs: { image: '', channel: 'red' },
        _meta: { title: 'PS_MASK' }
      },
      '4': {
        class_type: 'CLIPTextEncode',
        inputs: { text: '', clip: ['1', 1] },
        _meta: { title: 'PS_PROMPT' }
      },
      '5': {
        class_type: 'CLIPTextEncode',
        inputs: { text: 'text, watermark, blurry, low quality', clip: ['1', 1] },
        _meta: { title: 'PS_NEGATIVE' }
      },
      '6': {
        class_type: 'VAEEncodeForInpaint',
        inputs: {
          pixels: ['2', 0],
          vae: ['1', 2],
          mask: ['3', 0],
          grow_mask_by: 6
        },
        _meta: { title: '内补编码' }
      },
      '7': {
        class_type: 'KSampler',
        inputs: {
          seed: 0,
          steps: 20,
          cfg: 7,
          sampler_name: 'euler',
          scheduler: 'normal',
          denoise: 0.85,
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['5', 0],
          latent_image: ['6', 0]
        },
        _meta: { title: 'PS_SEED' }
      },
      '8': {
        class_type: 'VAEDecode',
        inputs: { samples: ['7', 0], vae: ['1', 2] },
        _meta: { title: 'VAE解码' }
      },
      '9': {
        class_type: 'PreviewImage',
        inputs: { images: ['8', 0] },
        _meta: { title: 'PS_OUTPUT' }
      }
    }
  },
  {
    id: 'builtin-img2img',
    name: '标准图生图（内置）',
    builtin: true,
    graph: {
      '1': {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: '__AUTO__' },
        _meta: { title: '模型加载器' }
      },
      '2': {
        class_type: 'LoadImage',
        inputs: { image: '' },
        _meta: { title: 'PS_IMAGE' }
      },
      '4': {
        class_type: 'CLIPTextEncode',
        inputs: { text: '', clip: ['1', 1] },
        _meta: { title: 'PS_PROMPT' }
      },
      '5': {
        class_type: 'CLIPTextEncode',
        inputs: { text: 'text, watermark, blurry, low quality', clip: ['1', 1] },
        _meta: { title: 'PS_NEGATIVE' }
      },
      '6': {
        class_type: 'VAEEncode',
        inputs: { pixels: ['2', 0], vae: ['1', 2] },
        _meta: { title: 'VAE编码' }
      },
      '7': {
        class_type: 'KSampler',
        inputs: {
          seed: 0,
          steps: 20,
          cfg: 7,
          sampler_name: 'euler',
          scheduler: 'normal',
          denoise: 0.65,
          model: ['1', 0],
          positive: ['4', 0],
          negative: ['5', 0],
          latent_image: ['6', 0]
        },
        _meta: { title: 'PS_SEED' }
      },
      '8': {
        class_type: 'VAEDecode',
        inputs: { samples: ['7', 0], vae: ['1', 2] },
        _meta: { title: 'VAE解码' }
      },
      '9': {
        class_type: 'PreviewImage',
        inputs: { images: ['8', 0] },
        _meta: { title: 'PS_OUTPUT' }
      }
    }
  }
]

module.exports = { BUILTIN_PRESETS }
