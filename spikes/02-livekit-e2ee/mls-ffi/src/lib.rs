// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0

//! Обвязка группы звонка для стенда S2: устройство и external sender (роль DS).
//! Из устройства наружу выходят только ключи медиа по фиксированной метке `CRYPTO.md` §5.2;
//! сам exporter не экспортируется (ADR-0016, «Последствия»).

use napi::bindgen_prelude::*;
use napi_derive::napi;

const MEDIA_LABEL: &str = "bebeberloga/v1 media";
const MEDIA_KEY_LEN: usize = 32;

fn err(e: s1_mls_core::Error) -> napi::Error {
    napi::Error::from_reason(e.to_string())
}

fn bad(text: &str) -> napi::Error {
    napi::Error::from_reason(text.to_owned())
}

fn epoch_u64(epoch: i64) -> Result<u64> {
    u64::try_from(epoch).map_err(|_| bad("эпоха отрицательна"))
}

#[napi(object)]
pub struct CommitResult {
    pub commit: Buffer,
    pub welcome: Option<Buffer>,
}

impl From<s1_mls_core::CommitOutput> for CommitResult {
    fn from(o: s1_mls_core::CommitOutput) -> Self {
        Self {
            commit: o.commit.into(),
            welcome: o.welcome.map(Into::into),
        }
    }
}

/// Устройство в группе звонка.
#[napi]
pub struct CallDevice {
    inner: s1_mls_core::Device,
}

#[napi]
impl CallDevice {
    #[napi(constructor)]
    pub fn new(name: String) -> Result<Self> {
        Ok(Self {
            inner: s1_mls_core::Device::new(&name).map_err(err)?,
        })
    }

    #[napi]
    pub fn key_package(&self) -> Result<Buffer> {
        self.inner.key_package().map(Into::into).map_err(err)
    }

    #[napi]
    pub fn create_group(&mut self, group_id: Buffer, external_sender: Buffer) -> Result<()> {
        self.inner
            .create_group(&group_id, Some(&external_sender))
            .map_err(err)
    }

    /// Commit по предложениям сервера, уже принятым через `receive`.
    #[napi]
    pub fn commit_pending(&mut self, group_id: Buffer) -> Result<CommitResult> {
        self.inner
            .commit_pending_proposals(&group_id)
            .map(Into::into)
            .map_err(err)
    }

    #[napi]
    pub fn merge_pending(&mut self, group_id: Buffer) -> Result<i64> {
        self.inner.merge_pending_commit(&group_id).map_err(err)?;
        self.epoch(group_id)
    }

    #[napi]
    pub fn clear_pending(&mut self, group_id: Buffer) -> Result<()> {
        self.inner.clear_pending_commit(&group_id).map_err(err)
    }

    #[napi]
    pub fn join(&mut self, welcome: Buffer) -> Result<i64> {
        let group_id = self.inner.join(&welcome).map_err(err)?;
        self.inner.epoch(&group_id).map(|e| e as i64).map_err(err)
    }

    /// Предложение или commit. Возвращает новую эпоху, если применён commit.
    #[napi]
    pub fn receive(&mut self, message: Buffer) -> Result<Option<i64>> {
        match self.inner.receive(&message).map_err(err)? {
            s1_mls_core::Received::Commit { epoch } => Ok(Some(epoch as i64)),
            _ => Ok(None),
        }
    }

    /// Устройства, удалённые последним применённым commit-ом (по его Remove-предложениям).
    #[napi]
    pub fn last_removed(&self) -> Vec<String> {
        self.inner.last_removed().to_vec()
    }

    #[napi]
    pub fn epoch(&self, group_id: Buffer) -> Result<i64> {
        self.inner.epoch(&group_id).map(|e| e as i64).map_err(err)
    }

    #[napi]
    pub fn members(&self, group_id: Buffer) -> Result<Vec<String>> {
        self.inner.members(&group_id).map_err(err)
    }

    /// Только для стенда: в продукте DS получает индекс листа иначе (ADR-0018).
    #[napi]
    pub fn leaf_index(&self, group_id: Buffer, name: String) -> Result<u32> {
        self.inner
            .leaf_index(&group_id, &name)
            .map(|i| i.u32())
            .map_err(err)
    }

    /// `media_key(device, class, encryptor_id, E)` из `CRYPTO.md` §5.2 для текущей эпохи.
    #[napi]
    pub fn media_key(
        &self,
        group_id: Buffer,
        device_id: Buffer,
        track_class: u8,
        encryptor_id: Buffer,
    ) -> Result<Buffer> {
        if device_id.len() != 16 || encryptor_id.len() != 8 {
            return Err(bad("device_id — 16 байт, encryptor_id — 8 байт"));
        }
        if !(1..=2).contains(&track_class) {
            return Err(bad("класс трека — 1 или 2"));
        }
        let mut context = Vec::with_capacity(25);
        context.extend_from_slice(&device_id);
        context.push(track_class);
        context.extend_from_slice(&encryptor_id);
        self.inner
            .export_secret(&group_id, MEDIA_LABEL, &context, MEDIA_KEY_LEN)
            .map(Into::into)
            .map_err(err)
    }
}

/// External sender: предложения Add и Remove от имени DS.
#[napi]
pub struct DeliverySigner {
    inner: s1_mls_core::ExternalSender,
}

#[napi]
impl DeliverySigner {
    #[napi(constructor)]
    pub fn new(name: String) -> Result<Self> {
        Ok(Self {
            inner: s1_mls_core::ExternalSender::new(&name).map_err(err)?,
        })
    }

    #[napi]
    pub fn public_info(&self) -> Result<Buffer> {
        self.inner.public_info().map(Into::into).map_err(err)
    }

    #[napi]
    pub fn propose_add(&self, group_id: Buffer, epoch: i64, key_package: Buffer) -> Result<Buffer> {
        self.inner
            .propose_add(&group_id, epoch_u64(epoch)?, &key_package)
            .map(Into::into)
            .map_err(err)
    }

    #[napi]
    pub fn propose_remove(&self, group_id: Buffer, epoch: i64, leaf: u32) -> Result<Buffer> {
        self.inner
            .propose_remove(
                &group_id,
                epoch_u64(epoch)?,
                openmls::prelude::LeafNodeIndex::new(leaf),
            )
            .map(Into::into)
            .map_err(err)
    }
}
