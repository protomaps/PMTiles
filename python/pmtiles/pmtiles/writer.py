import json
import tempfile
import gzip
import shutil
from contextlib import contextmanager
from .tile import (
    Entry,
    serialize_directory,
    Compression,
    serialize_header,
    tileid_to_zxy,
)


@contextmanager
def write(fname):
    f = open(fname, "wb")
    w = Writer(f)
    try:
        yield w
    finally:
        f.close()


def build_roots_leaves(entries, leaf_size):
    root_entries = []
    leaves_bytes = b""
    num_leaves = 0

    i = 0
    while i < len(entries):
        num_leaves += 1
        serialized = serialize_directory(entries[i : i + leaf_size])
        root_entries.append(
            Entry(entries[i].tile_id, len(leaves_bytes), len(serialized), 0)
        )
        leaves_bytes += serialized
        i += leaf_size

    return serialize_directory(root_entries), leaves_bytes, num_leaves


def optimize_directories(entries, target_root_len):
    test_bytes = serialize_directory(entries)
    if len(test_bytes) < target_root_len:
        return test_bytes, b"", 0

    leaf_size = 4096
    while True:
        root_bytes, leaves_bytes, num_leaves = build_roots_leaves(entries, leaf_size)
        if len(root_bytes) < target_root_len:
            return root_bytes, leaves_bytes, num_leaves
        leaf_size *= 2

def finalize_header(header, addressed_tiles_count, tile_entries, tile_contents_count, metadata, clustered, tile_data_length):
    header["addressed_tiles_count"] = addressed_tiles_count
    header["tile_entries_count"] = len(tile_entries)
    header["tile_contents_count"] = tile_contents_count

    tile_entries = sorted(tile_entries, key=lambda e: e.tile_id)

    header["min_zoom"] = tileid_to_zxy(tile_entries[0].tile_id)[0] if len(tile_entries) > 0 else 0
    # A run of identical tiles can continue into the next zoom level, so use the last tile it covers.
    header["max_zoom"] = tileid_to_zxy(tile_entries[-1].tile_id + tile_entries[-1].run_length - 1)[0] if len(tile_entries) > 0 else 0

    root_bytes, leaves_bytes, num_leaves = optimize_directories(
        tile_entries, 16384 - 127
    )

    compressed_metadata = gzip.compress(json.dumps(metadata).encode(), mtime=0)
    header["clustered"] = clustered
    header["internal_compression"] = Compression.GZIP
    header["root_offset"] = 127
    header["root_length"] = len(root_bytes)
    header["metadata_offset"] = header["root_offset"] + header["root_length"]
    header["metadata_length"] = len(compressed_metadata)
    header["leaf_directory_offset"] = (
        header["metadata_offset"] + header["metadata_length"]
    )
    header["leaf_directory_length"] = len(leaves_bytes)
    header["tile_data_offset"] = (
        header["leaf_directory_offset"] + header["leaf_directory_length"]
    )
    header["tile_data_length"] = tile_data_length
    header_bytes = serialize_header(header)

    return header_bytes, root_bytes, compressed_metadata, leaves_bytes

class Writer:
    def __init__(self, f):
        self.f = f
        self.tile_entries = []
        self.hash_to_offset = {}
        self.tile_f = tempfile.TemporaryFile()
        self.offset = 0
        self.addressed_tiles = 0
        self.clustered = True

    def write_tile(self, tileid, data):
        if len(self.tile_entries) > 0 and tileid < self.tile_entries[-1].tile_id:
            self.clustered = False

        hsh = hash(data)
        if hsh in self.hash_to_offset:
            last = self.tile_entries[-1]
            found = self.hash_to_offset[hsh]
            if tileid == last.tile_id + last.run_length and last.offset == found:
                self.tile_entries[-1].run_length += 1
            else:
                self.tile_entries.append(Entry(tileid, found, len(data), 1))
        else:
            self.tile_f.write(data)
            self.tile_entries.append(Entry(tileid, self.offset, len(data), 1))
            self.hash_to_offset[hsh] = self.offset
            self.offset += len(data)

        self.addressed_tiles += 1

    def finalize(self, header, metadata):
        header_bytes, root_bytes, compressed_metadata, leaves_bytes = finalize_header(header, self.addressed_tiles, self.tile_entries, len(self.hash_to_offset), metadata, self.clustered, self.offset)
        self.f.write(header_bytes)
        self.f.write(root_bytes)
        self.f.write(compressed_metadata)
        self.f.write(leaves_bytes)
        self.tile_f.seek(0)
        shutil.copyfileobj(self.tile_f, self.f)
        self.tile_f.close()
