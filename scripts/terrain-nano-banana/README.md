# Generate Conquestoria terrain art with Gemini

Use Python with Pillow and the same Gemini credentials as the [Nano Banana unit pipeline](../sprite-nano-banana/README.md). The terrain script imports the shared Gemini client, including the AI Studio and Vertex AI backends. Normal game builds and the runtime read the exported atlases directly.

Generate and review one sheet first, then use an approved crop as the reference for the other terrain. The sheet contains four full-bleed square variants in reading order. Check that each variant reads as its own biome at normal game zoom and contains no road or icon shapes. The exporter applies the pointy-top hex mask, writes three lossless WebP resolutions, and records the API model, prompt, reference hash, raw sheet hash, and exported hashes.

```sh
python3 scripts/terrain-nano-banana/generate.py grassland \
  --originals /tmp/conquestoria-terrain-originals \
  --out /tmp/conquestoria-terrain-review

python3 scripts/terrain-nano-banana/generate.py coast ocean \
  --reference /tmp/conquestoria-terrain-style.png \
  --originals /tmp/conquestoria-terrain-originals \
  --out /tmp/conquestoria-terrain-review

python3 -m unittest discover -s scripts/terrain-nano-banana
```

Keep original sheets outside Git. Copy the approved WebP files to `public/terrain-atlas/` and their JSON records to `design/terrain-atlas/`. Run the terrain catalog test after updating either directory. Use `--export-only` to rebuild atlases from already recorded originals without contacting Gemini.
