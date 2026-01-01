const rateLimit = require('express-rate-limit');

const registerLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15分钟
    max: 5, // 每个IP最多5次注册尝试
    message: { error: '注册尝试过于频繁，请稍后再试' },
    standardHeaders: true,
    legacyHeaders: false
});

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15分钟
    max: 10, // 每个IP最多10次登录尝试
    message: { error: '登录尝试过于频繁，请稍后再试' },
    standardHeaders: true,
    legacyHeaders: false
});

module.exports = {
    registerLimiter,
    loginLimiter
};