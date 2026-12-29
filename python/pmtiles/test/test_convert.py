import unittest
import sqlite3
from io import BytesIO
import os
import shutil
import json
from pmtiles.writer import Writer
from pmtiles.reader import Reader, MemorySource
from pmtiles.convert import (
    pmtiles_to_mbtiles,
    pmtiles_to_dir,
    mbtiles_to_pmtiles,
    mbtiles_to_header_json,
    disk_to_pmtiles
)
from pmtiles.tile import TileType, Compression


class TestConvert(unittest.TestCase):
    def tearDown(self):
        try:
            os.remove("test_tmp.pmtiles")
        except:
            pass
        try:
            os.remove("test_tmp.mbtiles")
        except:
            pass
        try:
            os.remove("test_tmp_2.mbtiles")
        except:
            pass
        try:
            shutil.rmtree("test_dir")
        except:
            pass
        try:
            os.remove("test_tmp_from_dir.pmtiles")
        except:
            pass

    def test_roundtrip(self):
        with open("test_tmp.pmtiles", "wb") as f:
            writer = Writer(f)
            writer.write_tile(0, b"0")
            writer.write_tile(1, b"1")
            writer.write_tile(2, b"2")
            writer.write_tile(3, b"3")
            writer.write_tile(4, b"4")
            writer.write_tile(5, b"5")
            writer.write_tile(6, b"6")
            writer.write_tile(7, b"7")

            header = {
                "tile_type": TileType.MVT,
                "tile_compression": Compression.GZIP,
                "min_zoom": 0,
                "max_zoom": 2,
                "min_lon_e7": 0,
                "max_lon_e7": 0,
                "min_lat_e7": 0,
                "max_lat_e7": 0,
                "center_zoom": 0,
                "center_lon_e7": 0,
                "center_lat_e7": 0,
                }
            
            metadata = {
                "vector_layers": ['vector','layers'],
                "tilestats":{'tile':'stats'},
                }
            metadata["minzoom"] = header["min_zoom"]
            metadata["maxzoom"] = header["max_zoom"]
            min_lon = header["min_lon_e7"] / 10000000
            min_lat = header["min_lat_e7"] / 10000000
            max_lon = header["max_lon_e7"] / 10000000
            max_lat = header["max_lat_e7"] / 10000000
            metadata["bounds"] = f"{min_lon},{min_lat},{max_lon},{max_lat}"
            center_lon = header["center_lon_e7"] / 10000000
            center_lat = header["center_lat_e7"] / 10000000
            center_zoom = header["center_zoom"]
            metadata["center"] = f"{center_lon},{center_lat},{center_zoom}"
            metadata["format"] = "pbf"

            writer.finalize(
                header,
                metadata,
            )

        pmtiles_to_mbtiles("test_tmp.pmtiles", "test_tmp.mbtiles")
        conn = sqlite3.connect('test_tmp.mbtiles')
        cursor = conn.cursor()
        res = cursor.execute("SELECT value from metadata where name = 'json'")
        data = res.fetchone()[0]
        json_metadata = json.loads(data)
        self.assertEqual(json_metadata['vector_layers'], ['vector', 'layers'])
        self.assertEqual(json_metadata['tilestats'], {'tile':'stats'})

        mbtiles_to_pmtiles("test_tmp.mbtiles", "test_tmp_2.pmtiles", 3)

        pmtiles_to_dir("test_tmp.pmtiles", "test_dir")

        disk_to_pmtiles("test_dir", "test_tmp_from_dir.pmtiles", maxzoom="auto", tile_format="pbz")

    def test_mbtiles_header(self):
        header, json_metadata = mbtiles_to_header_json(
            {
                "name": "test_name",
                "format": "pbf",
                "bounds": "-180.0,-85,180,85",
                "center": "-122.1906,37.7599,11",
                "minzoom": "1",
                "maxzoom": "2",
                "attribution": "<div>abc</div>",
                "compression": "gzip",
                "json": '{"vector_layers":[{"abc":123}],"tilestats":{"def":456}}',
            }
        )
        self.assertEqual(header["min_lon_e7"], -180 * 1e7)
        self.assertTrue(isinstance(header["min_lon_e7"], int))
        self.assertEqual(header["min_lat_e7"], -85 * 1e7)
        self.assertEqual(header["max_lon_e7"], 180 * 1e7)
        self.assertEqual(header["max_lat_e7"], 85 * 1e7)
        self.assertEqual(header["tile_type"], TileType.MVT)
        self.assertEqual(header["center_lon_e7"], -122.1906 * 1e7)
        self.assertEqual(header["center_lat_e7"], 37.7599 * 1e7)
        self.assertEqual(header["center_zoom"], 11)
        self.assertEqual(header["min_zoom"], 1)
        self.assertEqual(header["max_zoom"], 2)
        self.assertEqual(header["tile_compression"], Compression.GZIP)

        self.assertTrue("name" in json_metadata)
        self.assertTrue("format" in json_metadata)
        self.assertTrue("compression" in json_metadata)

    def test_mbtiles_missing_bounds_center(self):
        header, json_metadata = mbtiles_to_header_json(
            {
                "name": "test_name",
                "format": "pbf",
                "minzoom": "1",
                "maxzoom": "2",
                "attribution": "<div>abc</div>",
                "compression": "gzip",
                "json": '{"vector_layers":[{"abc":123}],"tilestats":{"def":456}}',
            }
        )
        self.assertEqual(header["min_lon_e7"], -180 * 1e7)
        self.assertTrue(isinstance(header["min_lon_e7"], int))
        self.assertEqual(header["min_lat_e7"], -850511287)
        self.assertEqual(header["max_lon_e7"], 180 * 1e7)
        self.assertEqual(header["max_lat_e7"], 850511287)
        self.assertEqual(header["center_lon_e7"], 0)
        self.assertEqual(header["center_lat_e7"], 0)
        self.assertEqual(header["center_zoom"], 1)

    def test_mbtiles_jpg_format(self):
        header, _ = mbtiles_to_header_json(
            {"format": "jpg", "minzoom": "0", "maxzoom": "1"}
        )
        self.assertEqual(header["tile_type"], TileType.JPEG)
        header, _ = mbtiles_to_header_json(
            {"format": "jpeg", "minzoom": "0", "maxzoom": "1"}
        )
        self.assertEqual(header["tile_type"], TileType.JPEG)

    def test_mbtiles_json_metadata_merged(self):
        header, json_metadata = mbtiles_to_header_json(
            {
                "name": "test_name",
                "format": "pbf",
                "minzoom": "1",
                "maxzoom": "2",
                "json": '{"vector_layers":[{"abc":123}],"tilestats":{"def":456}}',
            }
        )
        self.assertEqual(json_metadata["vector_layers"], [{"abc": 123}])
        self.assertEqual(json_metadata["tilestats"], {"def": 456})
        self.assertFalse("json" in json_metadata)
        self.assertEqual(json_metadata["name"], "test_name")

    def test_mbtiles_json_metadata_invalid(self):
        for value in ["{not json", "[1,2]", '"text"']:
            header, json_metadata = mbtiles_to_header_json(
                {"format": "pbf", "minzoom": "1", "maxzoom": "2", "json": value}
            )
            self.assertEqual(header["tile_type"], TileType.MVT)
            self.assertEqual(json_metadata["json"], value)

    def write_mbtiles(self, path, metadata):
        conn = sqlite3.connect(path)
        cursor = conn.cursor()
        cursor.execute("CREATE TABLE metadata (name text, value text);")
        cursor.execute(
            "CREATE TABLE tiles (zoom_level integer, tile_column integer, tile_row integer, tile_data blob);"
        )
        for k, v in metadata.items():
            cursor.execute("INSERT INTO metadata VALUES(?,?)", (k, v))
        cursor.execute("INSERT INTO tiles VALUES(0,0,0,?)", (b"0",))
        cursor.execute("INSERT INTO tiles VALUES(1,0,0,?)", (b"1",))
        cursor.execute("INSERT INTO tiles VALUES(2,0,0,?)", (b"2",))
        conn.commit()
        conn.close()

    def read_pmtiles(self, path):
        with open(path, "rb") as f:
            reader = Reader(MemorySource(f.read()))
            return reader.header(), reader.metadata()

    def test_mbtiles_file_jpg(self):
        self.write_mbtiles(
            "test_tmp.mbtiles",
            {"name": "test_name", "format": "jpg", "minzoom": "0", "maxzoom": "2"},
        )
        mbtiles_to_pmtiles("test_tmp.mbtiles", "test_tmp.pmtiles", None)
        header, metadata = self.read_pmtiles("test_tmp.pmtiles")
        self.assertEqual(header["tile_type"], TileType.JPEG)
        self.assertEqual(metadata["format"], "jpg")

    def test_mbtiles_file_vector_layers_roundtrip(self):
        vector_layers = [{"id": "water", "fields": {"name": "String"}}]
        tilestats = {"layerCount": 1, "layers": [{"layer": "water"}]}
        self.write_mbtiles(
            "test_tmp.mbtiles",
            {
                "name": "test_name",
                "format": "pbf",
                "minzoom": "0",
                "maxzoom": "2",
                "json": json.dumps(
                    {"vector_layers": vector_layers, "tilestats": tilestats}
                ),
            },
        )
        mbtiles_to_pmtiles("test_tmp.mbtiles", "test_tmp.pmtiles", 1)
        header, metadata = self.read_pmtiles("test_tmp.pmtiles")
        self.assertEqual(metadata["vector_layers"], vector_layers)
        self.assertEqual(metadata["tilestats"], tilestats)
        self.assertFalse("json" in metadata)
        self.assertEqual(header["max_zoom"], 1)
        self.assertEqual(metadata["maxzoom"], 1)

        pmtiles_to_mbtiles("test_tmp.pmtiles", "test_tmp_2.mbtiles")
        conn = sqlite3.connect("test_tmp_2.mbtiles")
        cursor = conn.cursor()
        res = cursor.execute("SELECT value from metadata where name = 'json'")
        json_metadata = json.loads(res.fetchone()[0])
        conn.close()
        self.assertEqual(json_metadata["vector_layers"], vector_layers)
        self.assertEqual(json_metadata["tilestats"], tilestats)
