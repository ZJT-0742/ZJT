require('dotenv').config();
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const cors = require('cors');
const { body, validationResult } = require('express-validator');
const rateLimit = require('./middleware/rate-limit');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// 中间件
app.use(cors());
app.use(express.json());
app.use(express.static('public'));
app.use(session({
    secret: process.env.SESSION_SECRET || 'chat-secret-key',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

// 数据库连接池
const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'chat_app',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// 存储在线用户
const onlineUsers = new Map();

// 注册路由
app.post('/api/register', rateLimit.registerLimiter, [
    body('username').isLength({ min: 3, max: 50 }).trim(),
    body('password').isLength({ min: 6 }),
    body('email').optional().isEmail()
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }

    const { username, password, email } = req.body;
    const ip = req.ip;
    const mac = req.headers['x-mac-address'] || 'unknown';

    try {
        // 检查用户名是否重复
        const [existingUser] = await pool.execute(
            'SELECT id FROM users WHERE username = ?',
            [username]
        );
        
        if (existingUser.length > 0) {
            return res.status(400).json({ error: '用户名已存在' });
        }

        // 检查同一设备是否已注册（通过IP+MAC）
        const [existingDevice] = await pool.execute(
            'SELECT id FROM users WHERE ip_address = ? AND mac_address = ?',
            [ip, mac]
        );

        if (existingDevice.length > 0) {
            return res.status(400).json({ error: '每台设备只能注册一个账号' });
        }

        // 加密密码
        const hashedPassword = await bcrypt.hash(password, 10);

        // 创建用户
        const [result] = await pool.execute(
            'INSERT INTO users (username, password, email, ip_address, mac_address) VALUES (?, ?, ?, ?, ?)',
            [username, hashedPassword, email, ip, mac]
        );

        req.session.userId = result.insertId;
        req.session.username = username;

        res.json({ 
            success: true, 
            message: '注册成功',
            userId: result.insertId,
            username: username
        });
    } catch (error) {
        console.error('注册错误:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 登录路由
app.post('/api/login', rateLimit.loginLimiter, [
    body('username').notEmpty(),
    body('password').notEmpty()
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }

    const { username, password } = req.body;

    try {
        const [users] = await pool.execute(
            'SELECT id, username, password FROM users WHERE username = ?',
            [username]
        );

        if (users.length === 0) {
            return res.status(401).json({ error: '用户名或密码错误' });
        }

        const user = users[0];
        const validPassword = await bcrypt.compare(password, user.password);

        if (!validPassword) {
            return res.status(401).json({ error: '用户名或密码错误' });
        }

        // 更新登录状态
        await pool.execute(
            'UPDATE users SET is_online = TRUE, last_login = NOW() WHERE id = ?',
            [user.id]
        );

        req.session.userId = user.id;
        req.session.username = user.username;

        res.json({ 
            success: true, 
            message: '登录成功',
            userId: user.id,
            username: user.username
        });
    } catch (error) {
        console.error('登录错误:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 登出路由
app.post('/api/logout', async (req, res) => {
    if (req.session.userId) {
        try {
            await pool.execute(
                'UPDATE users SET is_online = FALSE WHERE id = ?',
                [req.session.userId]
            );
            
            // 从在线用户中移除
            const socketId = onlineUsers.get(req.session.userId);
            if (socketId) {
                onlineUsers.delete(req.session.userId);
            }
        } catch (error) {
            console.error('登出错误:', error);
        }
    }
    
    req.session.destroy();
    res.json({ success: true, message: '已登出' });
});

// 搜索用户
app.get('/api/users/search', async (req, res) => {
    const { query } = req.query;
    const userId = req.session.userId;

    if (!userId) {
        return res.status(401).json({ error: '未登录' });
    }

    if (!query || query.length < 2) {
        return res.status(400).json({ error: '搜索词太短' });
    }

    try {
        const [users] = await pool.execute(
            `SELECT id, username, is_online, created_at 
             FROM users 
             WHERE username LIKE ? AND id != ?
             ORDER BY username LIMIT 20`,
            [`%${query}%`, userId]
        );

        res.json(users);
    } catch (error) {
        console.error('搜索错误:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 添加好友
app.post('/api/friends/add', async (req, res) => {
    const userId = req.session.userId;
    const { friendId } = req.body;

    if (!userId) {
        return res.status(401).json({ error: '未登录' });
    }

    if (userId === friendId) {
        return res.status(400).json({ error: '不能添加自己为好友' });
    }

    try {
        // 检查是否已是好友
        const [existing] = await pool.execute(
            'SELECT id FROM friendships WHERE user_id = ? AND friend_id = ?',
            [userId, friendId]
        );

        if (existing.length > 0) {
            return res.status(400).json({ error: '已经是好友' });
        }

        // 添加好友关系
        await pool.execute(
            'INSERT INTO friendships (user_id, friend_id) VALUES (?, ?), (?, ?)',
            [userId, friendId, friendId, userId]
        );

        res.json({ success: true, message: '好友添加成功' });
    } catch (error) {
        console.error('添加好友错误:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 获取好友列表
app.get('/api/friends', async (req, res) => {
    const userId = req.session.userId;

    if (!userId) {
        return res.status(401).json({ error: '未登录' });
    }

    try {
        const [friends] = await pool.execute(
            `SELECT u.id, u.username, u.is_online, 
                    MAX(m.created_at) as last_message_time,
                    COUNT(CASE WHEN m.is_read = FALSE AND m.receiver_id = ? THEN 1 END) as unread_count
             FROM friendships f
             JOIN users u ON u.id = f.friend_id
             LEFT JOIN messages m ON (m.sender_id = u.id AND m.receiver_id = ?) 
                                  OR (m.sender_id = ? AND m.receiver_id = u.id)
             WHERE f.user_id = ? AND f.status = 'accepted'
             GROUP BY u.id, u.username, u.is_online
             ORDER BY last_message_time DESC`,
            [userId, userId, userId, userId]
        );

        res.json(friends);
    } catch (error) {
        console.error('获取好友列表错误:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 获取聊天记录
app.get('/api/messages', async (req, res) => {
    const userId = req.session.userId;
    const { friendId, limit = 50, offset = 0 } = req.query;

    if (!userId) {
        return res.status(401).json({ error: '未登录' });
    }

    try {
        const [messages] = await pool.execute(
            `SELECT m.*, u.username as sender_name 
             FROM messages m
             JOIN users u ON u.id = m.sender_id
             WHERE (m.sender_id = ? AND m.receiver_id = ?)
                OR (m.sender_id = ? AND m.receiver_id = ?)
             ORDER BY m.created_at DESC
             LIMIT ? OFFSET ?`,
            [userId, friendId, friendId, userId, parseInt(limit), parseInt(offset)]
        );

        // 标记消息为已读
        await pool.execute(
            'UPDATE messages SET is_read = TRUE WHERE sender_id = ? AND receiver_id = ? AND is_read = FALSE',
            [friendId, userId]
        );

        res.json(messages.reverse());
    } catch (error) {
        console.error('获取消息错误:', error);
        res.status(500).json({ error: '服务器错误' });
    }
});

// Socket.io 连接处理
io.on('connection', (socket) => {
    console.log('新用户连接:', socket.id);

    // 用户登录
    socket.on('login', async (userId) => {
        try {
            onlineUsers.set(parseInt(userId), socket.id);
            
            // 更新在线状态
            await pool.execute(
                'UPDATE users SET is_online = TRUE WHERE id = ?',
                [userId]
            );

            // 广播在线状态给所有好友
            const [friends] = await pool.execute(
                'SELECT friend_id FROM friendships WHERE user_id = ? AND status = "accepted"',
                [userId]
            );

            friends.forEach(friend => {
                const friendSocketId = onlineUsers.get(friend.friend_id);
                if (friendSocketId) {
                    io.to(friendSocketId).emit('friend_online', { userId });
                }
            });
        } catch (error) {
            console.error('Socket登录错误:', error);
        }
    });

    // 发送私聊消息
    socket.on('private_message', async (data) => {
        const { to, message } = data;
        const from = Array.from(onlineUsers.entries())
            .find(([id, sid]) => sid === socket.id)?.[0];

        if (!from) return;

        try {
            // 保存消息到数据库
            const [result] = await pool.execute(
                'INSERT INTO messages (sender_id, receiver_id, message) VALUES (?, ?, ?)',
                [from, to, message]
            );

            const messageData = {
                id: result.insertId,
                sender_id: from,
                receiver_id: to,
                message: message,
                created_at: new Date()
            };

            // 发送给接收者
            const receiverSocketId = onlineUsers.get(to);
            if (receiverSocketId) {
                io.to(receiverSocketId).emit('private_message', messageData);
            }

            // 发送给自己（确认发送成功）
            socket.emit('message_sent', messageData);
        } catch (error) {
            console.error('发送消息错误:', error);
            socket.emit('error', { message: '发送消息失败' });
        }
    });

    // 用户断开连接
    socket.on('disconnect', async () => {
        const userId = Array.from(onlineUsers.entries())
            .find(([id, sid]) => sid === socket.id)?.[0];

        if (userId) {
            try {
                onlineUsers.delete(userId);
                
                // 更新离线状态
                await pool.execute(
                    'UPDATE users SET is_online = FALSE WHERE id = ?',
                    [userId]
                );

                // 广播离线状态给好友
                const [friends] = await pool.execute(
                    'SELECT friend_id FROM friendships WHERE user_id = ?',
                    [userId]
                );

                friends.forEach(friend => {
                    const friendSocketId = onlineUsers.get(friend.friend_id);
                    if (friendSocketId) {
                        io.to(friendSocketId).emit('friend_offline', { userId });
                    }
                });
            } catch (error) {
                console.error('断开连接处理错误:', error);
            }
        }
    });

    // 正在输入状态
    socket.on('typing', (data) => {
        const { to, isTyping } = data;
        const from = Array.from(onlineUsers.entries())
            .find(([id, sid]) => sid === socket.id)?.[0];

        if (from) {
            const receiverSocketId = onlineUsers.get(to);
            if (receiverSocketId) {
                io.to(receiverSocketId).emit('typing', {
                    from,
                    isTyping
                });
            }
        }
    });
});

// 启动服务器
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`服务器运行在 http://localhost:${PORT}`);
});