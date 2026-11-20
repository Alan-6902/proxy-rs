//! AIHub Key 保险箱：Key 明文只存 macOS 钥匙串，不落 SQLite
//!
//! 全部 Key 合成一个钥匙串条目（JSON，按 Key 的 SHA-256 索引），减少逐条授权。
//! 条目的访问控制默认只信任创建它的程序，重编或签名变化后可能需要重新授权。

use std::collections::HashMap;

use parking_lot::Mutex;

/// 钥匙串条目的 service 名；account 名用 Key 库的绝对路径，不同库互不覆盖
pub const KEYCHAIN_SERVICE: &str = "com.proxy-rs.aihub";

/// Key 哈希 → Key 明文
pub type KeyMap = HashMap<String, String>;

pub trait KeyVault: Send + Sync {
    /// 读出全部 Key；条目不存在时返回空表
    fn load(&self) -> anyhow::Result<KeyMap>;
    /// 整体覆盖写入
    fn save(&self, keys: &KeyMap) -> anyhow::Result<()>;
}

#[cfg(target_os = "macos")]
pub struct KeychainVault {
    account: String,
}

/// errSecItemNotFound
#[cfg(target_os = "macos")]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

#[cfg(target_os = "macos")]
impl KeyVault for KeychainVault {
    fn load(&self) -> anyhow::Result<KeyMap> {
        match security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, &self.account) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| anyhow::anyhow!("钥匙串里的 AIHub Key 格式无效: {e}")),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(KeyMap::new()),
            // 拒绝授权或钥匙串被锁：宁可启动失败，也不退回明文
            Err(e) => Err(anyhow::anyhow!("读取钥匙串失败（是否在弹窗里点了拒绝？）: {e}")),
        }
    }

    fn save(&self, keys: &KeyMap) -> anyhow::Result<()> {
        let bytes = serde_json::to_vec(keys)?;
        security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, &self.account, &bytes)
            .map_err(|e| anyhow::anyhow!("写入钥匙串失败: {e}"))
    }
}

/// 进程内保险箱：只用于测试
#[derive(Default)]
pub struct MemoryVault {
    inner: Mutex<KeyMap>,
}

impl KeyVault for MemoryVault {
    fn load(&self) -> anyhow::Result<KeyMap> {
        Ok(self.inner.lock().clone())
    }

    fn save(&self, keys: &KeyMap) -> anyhow::Result<()> {
        *self.inner.lock() = keys.clone();
        Ok(())
    }
}

/// 生产用保险箱。只支持 macOS：其他平台没有等价的系统凭证库，直接拒绝启动而不是退回明文
pub fn system_vault(account: &str) -> anyhow::Result<Box<dyn KeyVault>> {
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(KeychainVault { account: account.to_string() }))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        anyhow::bail!("AIHub Key 只支持存进 macOS 钥匙串，当前平台不可用")
    }
}
