use serde::Serialize;
use serde::ser::SerializeStruct;

pub const BINARY_PREVIEW_BYTES: usize = 64;
pub const TEXT_PREVIEW_CHARS: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RawCell {
    Null,
    Text(String),
    Binary(Vec<u8>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CellValue {
    Null,
    Text(String),
    LongText { preview: String, length: usize },
    Binary { hex: String, length: usize },
}

impl Serialize for CellValue {
    /// NULL は `null`、通常の文字列はそのまま、長い文字列とバイナリは種類付きのオブジェクトで渡す。
    ///
    /// 引数: `serializer` は出力先。
    /// 戻り値: シリアライズの結果。
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            CellValue::Null => serializer.serialize_none(),
            CellValue::Text(text) => serializer.serialize_str(text),
            CellValue::LongText { preview, length } => {
                let mut state = serializer.serialize_struct("LongText", 3)?;
                state.serialize_field("kind", "longText")?;
                state.serialize_field("preview", preview)?;
                state.serialize_field("length", length)?;
                state.end()
            }
            CellValue::Binary { hex, length } => {
                let mut state = serializer.serialize_struct("Binary", 3)?;
                state.serialize_field("kind", "binary")?;
                state.serialize_field("hex", hex)?;
                state.serialize_field("length", length)?;
                state.end()
            }
        }
    }
}

impl RawCell {
    /// 画面表示用の値に変換する。長い文字列とバイナリは先頭だけにする。
    ///
    /// 戻り値: 表示用の値。
    pub fn into_display(self) -> CellValue {
        match self {
            RawCell::Null => CellValue::Null,
            RawCell::Text(text) => {
                let length = text.chars().count();
                if length > TEXT_PREVIEW_CHARS {
                    CellValue::LongText {
                        preview: text.chars().take(TEXT_PREVIEW_CHARS).collect(),
                        length,
                    }
                } else {
                    CellValue::Text(text)
                }
            }
            RawCell::Binary(bytes) => CellValue::Binary {
                hex: hex_encode(&bytes[..bytes.len().min(BINARY_PREVIEW_BYTES)]),
                length: bytes.len(),
            },
        }
    }

    /// バイト列を、UTF-8 として読めれば文字列に、読めなければバイナリにする。
    ///
    /// 引数: `bytes` は値のバイト列。
    /// 戻り値: 変換した値。
    pub fn from_text_bytes(bytes: Vec<u8>) -> Self {
        match String::from_utf8(bytes) {
            Ok(text) => RawCell::Text(text),
            Err(err) => RawCell::Binary(err.into_bytes()),
        }
    }
}

/// バイト列を小文字の 16 進文字列にする。
///
/// 引数: `bytes` は変換するバイト列。
/// 戻り値: 16 進文字列。
pub fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 表示用の変換で長い値を切り詰めることを確かめる。
    #[test]
    fn display_truncates_large_values() {
        assert_eq!(RawCell::Null.into_display(), CellValue::Null);
        assert_eq!(
            RawCell::Text("abc".into()).into_display(),
            CellValue::Text("abc".into())
        );
        let long = "あ".repeat(TEXT_PREVIEW_CHARS + 5);
        match RawCell::Text(long).into_display() {
            CellValue::LongText { preview, length } => {
                assert_eq!(preview.chars().count(), TEXT_PREVIEW_CHARS);
                assert_eq!(length, TEXT_PREVIEW_CHARS + 5);
            }
            other => panic!("unexpected: {other:?}"),
        }
        match RawCell::Binary(vec![0xab; 100]).into_display() {
            CellValue::Binary { hex, length } => {
                assert_eq!(hex.len(), BINARY_PREVIEW_BYTES * 2);
                assert_eq!(length, 100);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// UTF-8 でないバイト列をバイナリとして扱うことを確かめる。
    #[test]
    fn invalid_utf8_becomes_binary() {
        assert_eq!(
            RawCell::from_text_bytes(vec![0xff, 0xfe]),
            RawCell::Binary(vec![0xff, 0xfe])
        );
        assert_eq!(
            RawCell::from_text_bytes("日本".as_bytes().to_vec()),
            RawCell::Text("日本".into())
        );
    }

    /// JSON での形を確かめる。
    #[test]
    fn serializes_for_frontend() {
        let cells = vec![
            CellValue::Null,
            CellValue::Text("x".into()),
            CellValue::Binary {
                hex: "00ff".into(),
                length: 2,
            },
        ];
        assert_eq!(
            serde_json::to_string(&cells).unwrap(),
            r#"[null,"x",{"kind":"binary","hex":"00ff","length":2}]"#
        );
    }
}
