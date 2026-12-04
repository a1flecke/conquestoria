import unittest

from PIL import Image

from terrain_export import export_atlas, split_variants


class TerrainAtlasTests(unittest.TestCase):
    def test_variants_follow_reading_order(self):
        sheet = Image.new('RGB', (512, 512))
        colors = ['red', 'green', 'blue', 'yellow']
        for index, color in enumerate(colors):
            x, y = (index % 2) * 256, (index // 2) * 256
            sheet.paste(color, (x, y, x + 256, y + 256))
        variants = split_variants(sheet)
        self.assertEqual([image.getpixel((128, 128)) for image in variants],
                         [(255, 0, 0), (0, 128, 0), (0, 0, 255), (255, 255, 0)])

    def test_atlas_has_pointy_hexes_and_transparent_gutters(self):
        variants = [Image.new('RGB', (256, 256), 'red')] * 4
        atlas = export_atlas(variants, 64)
        self.assertEqual(atlas.size, (120, 136))
        self.assertEqual(atlas.getpixel((30, 34)), (255, 0, 0, 255))
        self.assertEqual(atlas.getpixel((2, 2))[3], 0)
        self.assertEqual(atlas.getpixel((30, 5))[3], 255)
        self.assertEqual(atlas.getpixel((59, 34))[3], 0)
        self.assertEqual(atlas.getpixel((60, 34))[3], 0)


if __name__ == '__main__':
    unittest.main()
