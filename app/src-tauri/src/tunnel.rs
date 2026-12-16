//! SSH 本地端口转发,相当于 `ssh -L 本地端口:远端主机:远端端口 user@host`,可以同时转发多个端口。
//! 只用 russh(纯 Rust),不依赖系统里的 ssh 命令,所以密码登录也能用。
//! 服务器指纹:第一次连接时交给界面让用户确认,之后不一致就拒绝(防中间人)。
use russh::client::{self, Handle};
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
#[cfg(desktop)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Auth {
    Password { password: String },
    /// path 为空:依次试 ~/.ssh/id_ed25519、id_ecdsa、id_rsa(和 ssh 命令的默认行为一样)
    #[cfg(desktop)]
    Key { path: String, passphrase: Option<String> },
    /// Android 文件选择器提供内容,不需要广泛的存储访问权限。
    #[cfg(target_os = "android")]
    KeyText { text: String, passphrase: Option<String> },
}

#[derive(Clone, Debug)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    /// 已确认过的服务器指纹(SHA256:…);None = 第一次连接
    pub fingerprint: Option<String>,
}

/// 一条转发规则:本机 127.0.0.1:local → (经服务器)remote_host:remote_port
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Forward {
    pub local: u16,
    pub remote_host: String,
    pub remote: u16,
}

#[derive(Debug, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum TunnelError {
    /// 第一次连接:请用户确认指纹后带上它重连
    UnknownHost { fingerprint: String },
    /// 指纹和上次确认的不一致
    HostKeyChanged { expected: String, got: String },
    Auth { message: String },
    Connect { message: String },
    LocalPort { message: String },
}

impl std::fmt::Display for TunnelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownHost { fingerprint } => write!(f, "第一次连接这台服务器,指纹 {fingerprint}"),
            Self::HostKeyChanged { expected, got } => write!(f, "服务器指纹变了:之前 {expected},现在 {got}"),
            Self::Auth { message } | Self::Connect { message } | Self::LocalPort { message } => f.write_str(message),
        }
    }
}

struct Client {
    expected: Option<String>,
    seen: Arc<StdMutex<Option<String>>>,
}

fn fingerprint(k: &PublicKeyOrCertificate) -> String {
    match k {
        PublicKeyOrCertificate::PublicKey { key, .. } => key.fingerprint(HashAlg::Sha256).to_string(),
        PublicKeyOrCertificate::Certificate(c) => c.public_key().fingerprint(HashAlg::Sha256).to_string(),
    }
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let fp = fingerprint(key);
        *self.seen.lock().unwrap() = Some(fp.clone());
        Ok(self.expected.as_deref() == Some(fp.as_str()))
    }
}

#[cfg(desktop)]
pub fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

#[cfg(desktop)]
pub fn expand_home(p: &str) -> String {
    match p.strip_prefix('~') {
        Some(rest) => home().map(|h| format!("{}{rest}", h.display())).unwrap_or_else(|| p.to_string()),
        None => p.to_string(),
    }
}

/// 私钥文件:填了就用它;没填就找 ssh 默认的那几个
#[cfg(desktop)]
fn key_candidates(path: &str) -> Vec<String> {
    if !path.trim().is_empty() {
        return vec![expand_home(path.trim())];
    }
    ["id_ed25519", "id_ecdsa", "id_rsa"]
        .iter()
        .filter_map(|n| home().map(|h| h.join(".ssh").join(n)))
        .filter(|p| p.is_file())
        .map(|p| p.display().to_string())
        .collect()
}

async fn open(t: &Target) -> Result<Handle<Client>, TunnelError> {
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 3,
        // 关掉 Nagle:终端按键、网页小请求都是小包,不关的话每个包可能多等几十毫秒
        nodelay: true,
        ..Default::default()
    });
    let seen = Arc::new(StdMutex::new(None));
    let handler = Client { expected: t.fingerprint.clone(), seen: seen.clone() };
    let conn = tokio::time::timeout(Duration::from_secs(15), client::connect(config, (t.host.as_str(), t.port), handler)).await;
    let mut h = match conn {
        Err(_) => return Err(TunnelError::Connect { message: format!("连接 {}:{} 超时", t.host, t.port) }),
        Ok(Ok(h)) => h,
        Ok(Err(e)) => {
            let got = seen.lock().unwrap().clone();
            return Err(match (got, &t.fingerprint) {
                (Some(got), None) => TunnelError::UnknownHost { fingerprint: got },
                (Some(got), Some(exp)) if &got != exp => TunnelError::HostKeyChanged { expected: exp.clone(), got },
                _ => TunnelError::Connect { message: format!("连接 {}:{} 失败:{e}", t.host, t.port) },
            });
        }
    };
    let auth_err = |e: russh::Error| TunnelError::Auth { message: format!("登录失败:{e}") };
    match &t.auth {
        Auth::Password { password } => {
            if h.authenticate_password(&t.user, password).await.map_err(auth_err)?.success() {
                return Ok(h);
            }
            Err(TunnelError::Auth { message: "用户名或密码不对".into() })
        }
        #[cfg(target_os = "android")]
        Auth::KeyText { text, passphrase } => {
            let key = keys::decode_secret_key(text, passphrase.as_deref().filter(|s| !s.is_empty()))
                .map_err(|_| TunnelError::Auth { message: "无法读取私钥,请检查文件格式和口令".into() })?;
            let hash = h.best_supported_rsa_hash().await.map_err(auth_err)?.flatten();
            if h.authenticate_publickey(&t.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await.map_err(auth_err)?.success() {
                return Ok(h);
            }
            Err(TunnelError::Auth { message: "服务器不接受该私钥".into() })
        }
        #[cfg(desktop)]
        Auth::Key { path, passphrase } => {
            let cands = key_candidates(path);
            if cands.is_empty() {
                return Err(TunnelError::Auth { message: "没找到私钥:~/.ssh 下没有 id_ed25519 / id_ecdsa / id_rsa,请填私钥文件路径".into() });
            }
            let mut last = String::new();
            for p in &cands {
                let key = match keys::load_secret_key(p, passphrase.as_deref().filter(|s| !s.is_empty())) {
                    Ok(k) => k,
                    Err(e) => {
                        last = format!("读取私钥 {p} 失败:{e}");
                        continue;
                    }
                };
                let hash = h.best_supported_rsa_hash().await.map_err(auth_err)?.flatten();
                if h.authenticate_publickey(&t.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await.map_err(auth_err)?.success() {
                    return Ok(h);
                }
                last = format!("服务器不接受私钥 {p}");
            }
            Err(TunnelError::Auth { message: last })
        }
    }
}

/// SSH 连接:多个转发共用一条;断了(睡眠唤醒、换网络)由下一个本地连接触发重连
struct Session {
    target: Target,
    cur: StdMutex<Option<Arc<Handle<Client>>>>,
    reconnect: Mutex<()>,
}

impl Session {
    async fn handle(&self) -> Option<Arc<Handle<Client>>> {
        if let Some(h) = self.cur.lock().unwrap().clone().filter(|h| !h.is_closed()) {
            return Some(h);
        }
        let _g = self.reconnect.lock().await; // 同一时间只重连一次
        if let Some(h) = self.cur.lock().unwrap().clone().filter(|h| !h.is_closed()) {
            return Some(h);
        }
        let h = Arc::new(open(&self.target).await.ok()?);
        *self.cur.lock().unwrap() = Some(h.clone());
        Some(h)
    }

    fn drop_if(&self, h: &Arc<Handle<Client>>) {
        let mut g = self.cur.lock().unwrap();
        if g.as_ref().is_some_and(|c| Arc::ptr_eq(c, h)) {
            *g = None;
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ForwardStatus {
    /// 自动转发的(不在用户的转发表里)
    pub auto: bool,
    /// 自动转发:服务器上是哪个程序
    pub name: String,
    pub local: u16,
    pub remote_host: String,
    pub remote: u16,
    /// 本地端口没监听成功时的原因
    pub error: Option<String>,
    /// 当前经这条转发的连接数
    pub active: usize,
}

struct Listening {
    rule: Forward,
    error: Option<String>,
    active: Arc<AtomicUsize>,
}

/// 运行中的隧道。close() 或 drop 后本地端口释放、SSH 断开。
pub struct Tunnel {
    session: Arc<Session>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
    forwards: Vec<Listening>,
    autos: Vec<AutoForward>,
}

/// 服务器上报的一个正在监听的端口(GET /api/ports)
#[derive(Clone, Debug, Deserialize)]
pub struct RemotePort {
    pub port: u16,
    pub host: IpAddr,
    pub name: String,
}

/// 自动加上的转发
struct AutoForward {
    rule: Forward,
    name: String,
    active: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
    /// 点链接时临时加的:服务器没上报它也留着,直到断开
    pinned: bool,
    /// 连续几次没在服务器上报的列表里
    missed: u8,
}

const AUTO_MAX: usize = 64;

/// 本机这个端口上已经有程序在听(先连一下试试:macOS 上别的程序听在 0.0.0.0 时,再监听 127.0.0.1 也会成功,会抢走它的连接)
async fn local_busy(port: u16) -> bool {
    let hit = |ip: IpAddr| async move {
        let c = tokio::net::TcpStream::connect((ip, port));
        matches!(tokio::time::timeout(Duration::from_millis(300), c).await, Ok(Ok(_)))
    };
    let (a, b) = tokio::join!(hit([127, 0, 0, 1].into()), hit(std::net::Ipv6Addr::LOCALHOST.into()));
    a || b
}

/// 优先用和服务器上一样的端口号;被占用(或是 1024 以下的)就让系统挑一个
async fn bind_like(port: u16) -> Option<TcpListener> {
    if port >= 1024 && !local_busy(port).await {
        if let Ok(l) = TcpListener::bind(("127.0.0.1", port)).await {
            return Some(l);
        }
    }
    TcpListener::bind(("127.0.0.1", 0)).await.ok()
}

/// 判断服务器上某个端口有没有人听(不占着 Tunnel)
#[derive(Clone)]
pub struct Prober(Arc<Session>);

impl Prober {
    /// 依次试 IPv4 / IPv6 回环,返回连得上的那个
    pub async fn loopback(&self, port: u16) -> Option<IpAddr> {
        let h = self.0.handle().await?;
        for ip in [IpAddr::from([127, 0, 0, 1]), IpAddr::from(std::net::Ipv6Addr::LOCALHOST)] {
            let open = h.channel_open_direct_tcpip(ip.to_string(), port as u32, "127.0.0.1", 0);
            if let Ok(Ok(c)) = tokio::time::timeout(Duration::from_secs(5), open).await {
                let _ = c.close().await;
                return Some(ip);
            }
        }
        None
    }
}

impl Tunnel {
    pub fn prober(&self) -> Prober {
        Prober(self.session.clone())
    }

    /// 网页里的 localhost:port 该在本机打开哪个端口。None = 还没有对应的转发
    pub fn local_for(&self, port: u16) -> Option<u16> {
        let mine = || self.forwards.iter().filter(|f| f.error.is_none());
        // 转发表里写着的本机端口,原样打开;否则把它当成服务器上的端口,找转发到它的那条
        mine()
            .find(|f| f.rule.local == port)
            .or_else(|| mine().find(|f| f.rule.remote == port && is_loopback(&f.rule.remote_host)))
            .map(|f| f.rule.local)
            .or_else(|| self.autos.iter().find(|a| a.rule.remote == port).map(|a| a.rule.local))
            .or_else(|| self.autos.iter().find(|a| a.rule.local == port).map(|a| a.rule.local))
    }

    /// 加一条自动转发,返回本机端口
    pub async fn add_auto(&mut self, p: &RemotePort, pinned: bool) -> Option<u16> {
        if let Some(a) = self.autos.iter_mut().find(|a| a.rule.remote == p.port) {
            a.pinned |= pinned;
            return Some(a.rule.local);
        }
        if self.autos.len() >= AUTO_MAX {
            return None;
        }
        let l = bind_like(p.port).await?;
        let rule = Forward { local: l.local_addr().ok()?.port(), remote_host: p.host.to_string(), remote: p.port };
        let active = Arc::new(AtomicUsize::new(0));
        let task = tokio::spawn(serve(l, rule.clone(), self.session.clone(), active.clone()));
        let local = rule.local;
        self.autos.push(AutoForward { rule, name: p.name.clone(), active, task, pinned, missed: 0 });
        Some(local)
    }

    /// 按服务器上报的列表增减自动转发。用户转发表里已有的不重复加;连续两次没上报才撤(程序重启时不来回换端口)
    pub async fn sync_auto(&mut self, ports: &[RemotePort]) {
        self.autos.retain_mut(|a| {
            match ports.iter().find(|p| p.port == a.rule.remote) {
                // 监听地址变了(如从 127.0.0.1 换成 ::1):撤掉重加
                Some(p) if p.host.to_string() != a.rule.remote_host => {
                    a.task.abort();
                    return false;
                }
                Some(p) => {
                    a.missed = 0;
                    a.name = p.name.clone();
                }
                None => a.missed = a.missed.saturating_add(1),
            }
            let keep = a.pinned || a.missed < 2;
            if !keep {
                a.task.abort();
            }
            keep
        });
        for p in ports {
            let manual = self.forwards.iter().any(|f| f.error.is_none() && f.rule.remote == p.port && is_loopback(&f.rule.remote_host));
            if p.port != 0 && !manual {
                self.add_auto(p, false).await;
            }
        }
    }

    pub fn status(&self) -> Vec<ForwardStatus> {
        let autos = self.autos.iter().map(|a| ForwardStatus {
            auto: true,
            name: a.name.clone(),
            local: a.rule.local,
            remote_host: a.rule.remote_host.clone(),
            remote: a.rule.remote,
            error: None,
            active: a.active.load(Ordering::Relaxed),
        });
        self.forwards
            .iter()
            .map(|f| ForwardStatus {
                auto: false,
                name: String::new(),
                local: f.rule.local,
                remote_host: f.rule.remote_host.clone(),
                remote: f.rule.remote,
                error: f.error.clone(),
                active: f.active.load(Ordering::Relaxed),
            })
            .chain(autos)
            .collect()
    }

    pub async fn close(mut self) {
        for t in self.tasks.drain(..) {
            t.abort();
        }
        for a in self.autos.drain(..) {
            a.task.abort();
        }
        let h = self.session.cur.lock().unwrap().take();
        if let Some(h) = h {
            let _ = tokio::time::timeout(Duration::from_secs(2), h.disconnect(russh::Disconnect::ByApplication, "", "zh")).await;
        }
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
        for a in &self.autos {
            a.task.abort();
        }
    }
}

fn is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// 登录并开始转发。required = 必须监听成功的那条(网页),它的端口被占用就整体失败;其余的失败只记在状态里。
pub async fn start(t: Target, rules: Vec<Forward>, required: usize) -> Result<Tunnel, TunnelError> {
    let first = open(&t).await?;
    let session = Arc::new(Session { target: t, cur: StdMutex::new(Some(Arc::new(first))), reconnect: Mutex::new(()) });
    let mut tasks = vec![];
    let mut forwards = vec![];
    for (i, rule) in rules.into_iter().enumerate() {
        let active = Arc::new(AtomicUsize::new(0));
        match TcpListener::bind(("127.0.0.1", rule.local)).await {
            Ok(l) => {
                tasks.push(tokio::spawn(serve(l, rule.clone(), session.clone(), active.clone())));
                forwards.push(Listening { rule, error: None, active });
            }
            Err(e) => {
                let msg = format!("本机端口 {} 被占用(或没有权限):{e}", rule.local);
                if i == required {
                    for t in &tasks {
                        t.abort();
                    }
                    return Err(TunnelError::LocalPort { message: msg });
                }
                forwards.push(Listening { rule, error: Some(msg), active });
            }
        }
    }
    Ok(Tunnel { session, tasks, forwards, autos: vec![] })
}

async fn serve(listener: TcpListener, rule: Forward, session: Arc<Session>, active: Arc<AtomicUsize>) {
    loop {
        let Ok((mut sock, peer)) = listener.accept().await else { continue };
        let _ = sock.set_nodelay(true);
        let (session, rule, active) = (session.clone(), rule.clone(), active.clone());
        // 每个本地连接各开一个 SSH 通道,互不等待(浏览器会同时发很多请求)
        tokio::spawn(async move {
            let mut ch = None;
            for _ in 0..2 {
                let Some(h) = session.handle().await else { break };
                match h.channel_open_direct_tcpip(rule.remote_host.clone(), rule.remote as u32, peer.ip().to_string(), peer.port() as u32).await {
                    Ok(c) => {
                        ch = Some(c);
                        break;
                    }
                    Err(_) if h.is_closed() => session.drop_if(&h), // 连接断了:重连再试一次
                    Err(_) => break,                               // 服务器那边这个端口没人监听
                }
            }
            let Some(ch) = ch else { return };
            active.fetch_add(1, Ordering::Relaxed);
            let mut stream = ch.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
            active.fetch_sub(1, Ordering::Relaxed);
        });
    }
}
