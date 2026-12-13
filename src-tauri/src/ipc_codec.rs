use byteorder::{ByteOrder, LittleEndian};
use serde::de::DeserializeOwned;
use serde::Serialize;

pub const IPC_MAGIC: &[u8; 8] = b"WAVEIPC1";

#[inline]
pub fn align8(n: usize) -> usize {
    (n + 7) & !7
}

/// Decodes a `WAVEIPC1` binary IPC frame into its deserialized JSON metadata header
/// plus a borrowed slice referencing the 8-byte-aligned raw binary payload region.
pub fn decode_ipc_frame<T: DeserializeOwned>(bytes: &[u8]) -> Result<(T, &[u8]), String> {
    if bytes.len() < 16 {
        return Err("WAVEIPC1 二进制帧过短。".to_string());
    }
    if &bytes[0..8] != IPC_MAGIC {
        return Err("WAVEIPC1 二进制帧魔数不匹配。".to_string());
    }
    let meta_len = LittleEndian::read_u32(&bytes[8..12]) as usize;
    if 12 + meta_len > bytes.len() {
        return Err("WAVEIPC1 元数据长度越界。".to_string());
    }
    let meta: T = serde_json::from_slice(&bytes[12..12 + meta_len])
        .map_err(|e| format!("WAVEIPC1 元数据解析失败: {}", e))?;
    let payload_off = align8(12 + meta_len);
    if payload_off > bytes.len() {
        return Err("WAVEIPC1 载荷对齐偏移越界。".to_string());
    }
    Ok((meta, &bytes[payload_off..]))
}

/// Encodes JSON metadata + zero or more raw byte sections (each 8-byte aligned) into a `WAVEIPC1` packet.
pub fn encode_ipc_frame<T: Serialize>(meta: &T, sections: &[&[u8]]) -> Result<Vec<u8>, String> {
    let meta_json =
        serde_json::to_vec(meta).map_err(|e| format!("WAVEIPC1 元数据序列化失败: {}", e))?;
    let header_padded = align8(12 + meta_json.len());
    let mut total = header_padded;
    for sec in sections {
        total += align8(sec.len());
    }

    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(IPC_MAGIC);
    out.extend_from_slice(&(meta_json.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_json);
    out.resize(header_padded, 0);

    for sec in sections {
        out.extend_from_slice(sec);
        let next_aligned = align8(out.len());
        out.resize(next_aligned, 0);
    }
    Ok(out)
}

/// Reads `count` little-endian `f64` values from `payload` at byte offset `*cursor`
/// and advances `*cursor` to the next 8-byte-aligned boundary.
pub fn read_f64_vec(payload: &[u8], cursor: &mut usize, count: usize) -> Result<Vec<f64>, String> {
    let byte_len = count.checked_mul(8).ok_or("f64 长度溢出")?;
    let end = cursor.checked_add(byte_len).ok_or("f64 偏移溢出")?;
    if end > payload.len() {
        return Err(format!(
            "WAVEIPC1 f64 切片越界: need {} bytes at {}, payload={}",
            byte_len,
            *cursor,
            payload.len()
        ));
    }
    let slice = &payload[*cursor..end];
    let mut out = Vec::with_capacity(count);
    for chunk in slice.chunks_exact(8) {
        out.push(LittleEndian::read_f64(chunk));
    }
    *cursor = align8(end);
    Ok(out)
}

/// Reads `count` little-endian `f32` values from `payload` at byte offset `*cursor`
/// and advances `*cursor` to the next 8-byte-aligned boundary.
pub fn read_f32_vec(payload: &[u8], cursor: &mut usize, count: usize) -> Result<Vec<f32>, String> {
    let byte_len = count.checked_mul(4).ok_or("f32 长度溢出")?;
    let end = cursor.checked_add(byte_len).ok_or("f32 偏移溢出")?;
    if end > payload.len() {
        return Err(format!(
            "WAVEIPC1 f32 切片越界: need {} bytes at {}, payload={}",
            byte_len,
            *cursor,
            payload.len()
        ));
    }
    let slice = &payload[*cursor..end];
    let mut out = Vec::with_capacity(count);
    for chunk in slice.chunks_exact(4) {
        out.push(LittleEndian::read_f32(chunk));
    }
    *cursor = align8(end);
    Ok(out)
}

pub fn f64_slice_to_le_bytes(data: &[f64]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(data.len() * 8);
    for &v in data {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    buf
}

pub fn f32_slice_to_le_bytes(data: &[f32]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(data.len() * 4);
    for &v in data {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    buf
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, Serialize, Deserialize, PartialEq)]
    struct TestHeader {
        n: usize,
        label: String,
    }

    #[test]
    fn round_trips_waveipc1_frame() {
        let hdr = TestHeader {
            n: 3,
            label: "ok".to_string(),
        };
        let t = [0.0_f64, 1.5, 3.25];
        let v = [10.0_f32, -20.5, 30.25];
        let tb = f64_slice_to_le_bytes(&t);
        let vb = f32_slice_to_le_bytes(&v);
        let frame = encode_ipc_frame(&hdr, &[&tb, &vb]).expect("encode");
        let (dec_hdr, payload): (TestHeader, &[u8]) = decode_ipc_frame(&frame).expect("decode");
        assert_eq!(dec_hdr, hdr);
        let mut cursor = 0;
        let dec_t = read_f64_vec(payload, &mut cursor, 3).expect("t");
        let dec_v = read_f32_vec(payload, &mut cursor, 3).expect("v");
        assert_eq!(dec_t, t);
        assert_eq!(dec_v, v);
    }
}
