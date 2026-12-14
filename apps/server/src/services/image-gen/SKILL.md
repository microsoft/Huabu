# Azure OpenAI Image Generation

Use this Service when the user asks you to generate an image through their configured Azure OpenAI image deployment.

`entry.mjs` is an executable starting point for basic prompt-to-image generation, not a complete provider SDK. With a compatible Node available in your environment, run `node entry.mjs --help` first to read the runtime options, current configured defaults, and Manifest-defined choices. Then run `node entry.mjs --prompt "<prompt>" --quality <value> --output <path>`, or use `--prompt-file <path>` for a file-backed prompt. It obtains the current Manifest and configuration through the Huabu Service SDK; never print or persist the supplied credentials, and send them only to the intended provider.

When the task needs image editing or another provider feature that the entry does not implement, read the [Azure OpenAI image generation documentation](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/dall-e?tabs=command-line%2Ckeyless%2Ctypescript-keyless&pivots=programming-language-typescript), modify the local Package copy, and keep configuration retrieval through `HUABU_SERVICE_SDK_URL`. The daemon does not provide Node; without it, use the authenticated HTTP lease described by the root Space guide and your own HTTP client rather than invoking this JS entry.

The entry writes the generated image to the requested local path. Upload it through the existing Huabu RFS artifact workflow only when the user's task requires durable Space content.

When the image is going onto the Space, decide its size first and pass it as `--size <width>x<height>`. Create the Image node as a placeholder with those proportions before you generate, then set its `src` once the image is uploaded; the Space guide describes placeholders under "Execute Space commands". Without `--size` the provider chooses the size, and the placeholder can only guess the proportions.
