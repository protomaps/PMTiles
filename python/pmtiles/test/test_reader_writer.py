import gzip
import unittest
from io import BytesIO
import time
from pmtiles.writer import Writer
from pmtiles.reader import all_tiles, Reader, MemorySource
from pmtiles.tile import Compression, TileType, tileid_to_zxy, zxy_to_tileid
from pmtiles.tile import serialize_header


class TestReaderWriter(unittest.TestCase):
    def test_roundtrip(self):
        buf = BytesIO()
        writer = Writer(buf)
        writer.write_tile(zxy_to_tileid(0, 0, 0), b"1")
        writer.write_tile(zxy_to_tileid(1, 0, 0), b"2")
        writer.write_tile(zxy_to_tileid(2, 0, 0), b"3")
        writer.finalize(
            {
                "tile_compression": Compression.UNKNOWN,
                "tile_type": TileType.UNKNOWN,
            },
            {"key": "value"},
        )

        reader = Reader(MemorySource(buf.getvalue()))
        self.assertEqual(reader.header()["version"], 3)
        self.assertEqual(reader.header()["min_zoom"], 0)
        self.assertEqual(reader.header()["max_zoom"], 2)
        self.assertEqual(reader.header()["clustered"], True)
        self.assertEqual(reader.metadata()["key"], "value")
        self.assertEqual(reader.get(0, 0, 0), b"1")
        self.assertEqual(reader.get(1, 0, 0), b"2")
        self.assertEqual(reader.get(2, 0, 0), b"3")
        self.assertEqual(reader.get(3, 0, 0), None)

    def test_uncompressed_directories(self):
        tile = gzip.compress(b"x")
        # One entry per directory: count, tile ID, run length, length, offset + 1.
        leaf = bytes([1, 0, 1, len(tile), 1])
        root = bytes([1, 0, 0, len(leaf), 1])
        metadata = b"{}"
        leaf_offset = 127 + len(root) + len(metadata)
        header = serialize_header({
            "root_offset": 127,
            "root_length": len(root),
            "metadata_offset": 127 + len(root),
            "metadata_length": len(metadata),
            "leaf_directory_offset": leaf_offset,
            "leaf_directory_length": len(leaf),
            "tile_data_offset": leaf_offset + len(leaf),
            "tile_data_length": len(tile),
            "clustered": True,
            "internal_compression": Compression.NONE,
            "tile_compression": Compression.GZIP,
            "tile_type": TileType.UNKNOWN,
            "min_zoom": 0,
            "max_zoom": 0,
        })
        source = MemorySource(header + root + metadata + leaf + tile)
        self.assertEqual(Reader(source).get(0, 0, 0), tile)
        self.assertEqual(list(all_tiles(source)), [((0, 0, 0), tile)])

    def test_roundtrip_unclustered(self):
        buf = BytesIO()
        writer = Writer(buf)
        writer.write_tile(zxy_to_tileid(1, 0, 0), b"2")
        writer.write_tile(zxy_to_tileid(0, 0, 0), b"1")
        writer.finalize(
            {
                "tile_compression": Compression.UNKNOWN,
                "tile_type": TileType.UNKNOWN,
            },
            {},
        )

        reader = Reader(MemorySource(buf.getvalue()))
        self.assertEqual(reader.header()["clustered"], False)
    
    def test_roundtrip_empty(self):
        buf = BytesIO()
        writer = Writer(buf)
        writer.finalize(
            {
                "tile_compression": Compression.UNKNOWN,
                "tile_type": TileType.UNKNOWN,
            },
            {},
        )

        reader = Reader(MemorySource(buf.getvalue()))
        self.assertEqual(len(list(all_tiles(reader.get_bytes))), 0)

    def test_all_tiles(self):
        buf = BytesIO()
        writer = Writer(buf)
        writer.write_tile(zxy_to_tileid(0, 0, 0), b"1")
        writer.write_tile(zxy_to_tileid(1, 0, 0), b"1")
        writer.write_tile(zxy_to_tileid(2, 0, 0), b"2")
        writer.finalize(
            {
                "tile_compression": Compression.UNKNOWN,
                "tile_type": TileType.UNKNOWN,
            },
            {"key": "value"},
        )

        reader = Reader(MemorySource(buf.getvalue()))
        tiles = list(all_tiles(reader.get_bytes))
        self.assertEqual(tiles, [
            ((0,0,0), b"1"),
            ((1,0,0), b"1"),
            ((2,0,0), b"2"),
        ])

    def test_reproducible_write(self):
        def get_bytes():
            buf = BytesIO()
            writer = Writer(buf)
            writer.write_tile(zxy_to_tileid(0, 0, 0), b"1")
            writer.write_tile(zxy_to_tileid(1, 0, 0), b"2")
            writer.write_tile(zxy_to_tileid(2, 0, 0), b"3")
            writer.finalize(
                {
                    "tile_compression": Compression.UNKNOWN,
                    "tile_type": TileType.UNKNOWN,
                },
                {"key": "value"},
            )
            return buf.getvalue()
        bytes_1 = get_bytes()
        time.sleep(2)
        bytes_2 = get_bytes()
        self.assertEqual(bytes_1, bytes_2)