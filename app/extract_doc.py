#!/usr/bin/env python3
"""Extract text from legacy OLE2 .doc (Word 97-2003) via FIB + CLX piece table.
Pure Python using olefile; handles compressed (ANSI) and UTF-16LE pieces.
"""
import struct
import sys
from pathlib import Path

import olefile


def _find_clx(table: bytes):
    """Return PlcPcd bytes from CLX (skip Prc entries, read Pcdt)."""
    i = 0
    n = len(table)
    while i < n:
        clxt = table[i]
        i += 1
        if clxt == 0x01:  # Prc
            if i + 2 > n:
                break
            cb_grpprl = struct.unpack_from('<H', table, i)[0]
            i += 2 + cb_grpprl
        elif clxt == 0x02:  # Pcdt
            if i + 4 > n:
                break
            lcb = struct.unpack_from('<I', table, i)[0]
            i += 4
            return table[i:i + lcb]
        else:
            break
    return b''


def extract_doc(path: Path) -> str:
    ole = olefile.OleFileIO(str(path))
    try:
        wd = ole.openstream('WordDocument').read()
        # FIB base
        w_ident, = struct.unpack_from('<H', wd, 0)
        if w_ident != 0xA5EC:
            raise ValueError(f'not a Word .doc (wIdent={w_ident:#x})')
        flags, = struct.unpack_from('<H', wd, 0x0A)
        f_which_tbl = (flags >> 9) & 0x01
        f_complex = (flags >> 2) & 0x01
        n_fib, = struct.unpack_from('<H', wd, 0x20)
        # fcClx / lcbClx location depends on nFib generation
        if n_fib >= 0x00D9:
            fc_clx, lcb_clx = struct.unpack_from('<II', wd, 0x01A2)
        elif n_fib >= 0x00C1:
            fc_clx, lcb_clx = struct.unpack_from('<II', wd, 0x019A)
        else:
            fc_clx, lcb_clx = struct.unpack_from('<II', wd, 0x01A2)
        tbl_name = '1Table' if f_which_tbl else '0Table'
        if not ole.exists(tbl_name):
            tbl_name = '0Table' if ole.exists('0Table') else '1Table'
        tbl = ole.openstream(tbl_name).read()
        clx = tbl[fc_clx:fc_clx + lcb_clx]
        plc = _find_clx(clx)
        if not plc:
            # fallback: whole WordDocument text region via fcMin/fcMac
            fc_min, fc_mac = struct.unpack_from('<II', wd, 0x18)
            raw = wd[fc_min:fc_mac]
            return _decode(raw, False)

        n = (len(plc) - 4) // 12
        if n <= 0:
            return ''
        cps = struct.unpack_from(f'<{n + 1}I', plc, 0)
        pcd_off = (n + 1) * 4
        parts = []
        for k in range(n):
            pcd = plc[pcd_off + k * 8:pcd_off + (k + 1) * 8]
            if len(pcd) < 8:
                break
            fc = struct.unpack_from('<I', pcd, 2)[0]
            compressed = bool(fc & 0x40000000)
            offset = fc & 0x3FFFFFFF
            cp_len = cps[k + 1] - cps[k]
            if compressed:
                byte_off = offset // 2
                raw = wd[byte_off:byte_off + cp_len]
                parts.append(_decode(raw, True))
            else:
                raw = wd[offset:offset + cp_len * 2]
                parts.append(_decode(raw, False))
        return ''.join(parts)
    finally:
        ole.close()


def _decode(raw: bytes, compressed: bool) -> str:
    if compressed:
        s = raw.decode('cp1252', errors='replace')
    else:
        s = raw.decode('utf-16le', errors='replace')
    # Normalize Word control chars
    return (s.replace('\r', '\n')
             .replace('\x07', '\t')   # cell / row mark
             .replace('\x0b', '\n')   # soft line break
             .replace('\x0c', '\n')   # page break
             .replace('\x13', '').replace('\x14', '').replace('\x15', ''))


if __name__ == '__main__':
    text = extract_doc(Path(sys.argv[1]))
    if len(sys.argv) > 2:
        Path(sys.argv[2]).write_text(text, encoding='utf-8')
    else:
        sys.stdout.write(text)
