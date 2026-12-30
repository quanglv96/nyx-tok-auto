// FEAT-039: nhận tín hiệu "có việc" từ admin-service qua Cloudflare tunnel. Dùng chung tunnel với sbok nhưng chạy
// cloudflared riêng, không đụng tiến trình của sbok
import crypto from 'crypto';
import http from 'http';
import {spawn} from 'child_process';
import {log, logWarn} from './logger.js';

const TAG = 'AFF';
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

// POST /ntt-auto đúng khoá API admin → 202 rồi gọi onWake; nội dung gửi kèm không được đọc
export function startServer({affApiKey, tunnelPort}, onWake) {
    const want = Buffer.from(affApiKey ?? '');
    const authorized = req => {
        const key = Buffer.from(req.headers['x-api-key'] ?? '');
        return want.length > 0 && key.length === want.length && crypto.timingSafeEqual(key, want);
    };
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/ntt-auto/health') { // FEAT-049: kiểm tra app còn sống, không cần khoá
            res.writeHead(200, {'Content-Type': 'application/json', Connection: 'close'}).end('{"status":"UP"}');
            return;
        }
        let status = 404;
        if (req.method === 'POST' && req.url === '/ntt-auto') status = authorized(req) ? 202 : 401;
        res.writeHead(status, {Connection: 'close'}).end();
        if (status === 202) onWake();
    });
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(tunnelPort, '127.0.0.1', () => resolve(server));
    });
}

// Giữ cloudflared chạy tới khi gọi stop(); token đi qua biến môi trường để không lộ trên dòng lệnh
export function startTunnel(token, {spawnImpl = spawn, retryMs = RETRY_MS} = {}) {
    let child = null;
    let timer = null;
    let stopped = false;
    let wait = retryMs;

    function launch() {
        const started = Date.now();
        let stderr = '';
        timer = null;
        child = spawnImpl('cloudflared', ['tunnel', '--no-autoupdate', 'run'],
            {env: {...process.env, TUNNEL_TOKEN: token}, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']});
        // Giữ 20 dòng cuối, không cắt giữa dòng để che được trọn token
        child.stderr.on('data', d => { stderr = (stderr + d).split('\n').slice(-20).join('\n'); });
        child.on('error', err => {
            if (err.code !== 'ENOENT') return drop(err.message, started);
            stopped = true;
            logWarn(TAG, 'Máy chưa cài cloudflared nên không bật được tunnel — app vẫn hỏi việc mỗi 30 giây');
        });
        child.on('close', code => {
            const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean);
            const reason = lines.filter(l => /\b(ERR|FTL)\b/.test(l)).at(-1) ?? lines.at(-1) ?? '';
            drop(`mã ${code} ${reason}`, started);
        });
    }

    function drop(reason, started) {
        if (stopped || timer) return;
        if (Date.now() - started > RETRY_MAX_MS) wait = retryMs; // đã chạy ổn định thì tính lại từ đầu
        logWarn(TAG, `Tunnel dừng, chạy lại sau ${wait / 1000} giây: ${reason.replaceAll(token, '***').slice(0, 300)}`);
        timer = setTimeout(launch, wait);
        wait = Math.min(wait * 2, RETRY_MAX_MS);
    }

    launch();
    log(TAG, '🌐 Đã chạy cloudflared để nhận tín hiệu có việc từ admin');
    return {
        stop() {
            stopped = true;
            clearTimeout(timer);
            child.kill();
        },
    };
}
