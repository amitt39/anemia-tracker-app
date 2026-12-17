require("dotenv").config();

const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const {
  createOtpRequestSuccessResponse,
  canReturnDevelopmentOtp,
  getOtpCooldownState,
  getDemoParentOtpConfig,
  getOtpSmsProvider,
  isMockOtpSmsProviderEnabled,
  isValidPhoneNumber,
  validateIndianMobileNumber,
  isOtpSmsDeliveryConfigured,
  normalizePhoneNumber,
  recordOtpRequestCooldown,
  sendOtpSms,
  validateDemoParentOtpConfiguration,
} = require("./otp");
const {
  isEmailDeliveryConfigured,
  sendPasswordResetEmail,
} = require("./email");

function phoneValidationMessage(phoneNumber) {
  const result = validateIndianMobileNumber(phoneNumber);
  if (result.reason === "required") return "Phone number is required.";
  if (result.reason === "incomplete")
    return "Enter a complete 10-digit Indian mobile number.";
  if (result.reason === "prefix")
    return "Indian mobile numbers must start with 6, 7, 8, or 9.";
  if (result.reason === "country_code")
    return "Use a valid Indian number with the +91 country code.";
  return "Enter a valid Indian mobile number.";
}

const CANONICAL_PARENT_PHONE_SQL =
  "regexp_replace(phone_number, '[^0-9+]', '', 'g')";
const PARENT_COLUMNS =
  "parent_id, phone_number, phone_verified_at, status, created_at";

async function lockParentPhone(client, phoneNumber) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [phoneNumber],
  );
}

async function findParentByCanonicalPhone(client, phoneNumber, forUpdate = false) {
  return client.query(
    `SELECT ${PARENT_COLUMNS} FROM parents WHERE ${CANONICAL_PARENT_PHONE_SQL} = $1${forUpdate ? " FOR UPDATE" : ""}`,
    [phoneNumber],
  );
}

async function getOrCreateParentByPhone(client, phoneNumber) {
  await lockParentPhone(client, phoneNumber);
  const existing = await findParentByCanonicalPhone(client, phoneNumber, true);
  if (existing.rows.length > 0) return existing.rows[0];

  const created = await client.query(
    `INSERT INTO parents (phone_number) VALUES ($1) RETURNING ${PARENT_COLUMNS}`,
    [phoneNumber],
  );
  return created.rows[0];
}

const app = express();
const PORT = process.env.PORT || 3000;
const parentOtpStore = new Map();
let server;
let shutdownInProgress = false;
const SUPPORTED_GRADES = Array.from(
  { length: 12 },
  (_, index) => `Class ${index + 1}`,
);

// Middleware
const allowedOrigins = (process.env.CORS_ORIGINS || "http://localhost:8081")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    credentials: true,
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(null, false);
    },
  }),
);
app.use(express.json());

function requireJsonBody(req, res, next) {
  if (req.body === undefined || req.body === null) {
    return res.status(400).json({
      message: "Request body is required",
    });
  }

  return next();
}

function requirePositiveIntegerParam(req, res, paramName) {
  const value = req.params[paramName];

  if (!/^[1-9]\d*$/.test(value || "")) {
    res.status(400).json({
      message: `${paramName} must be a positive integer`,
    });
    return false;
  }

  return true;
}

function requireMaxStringLength(res, fieldName, value, maxLength) {
  if (value.trim().length > maxLength) {
    res.status(400).json({
      message: `${fieldName} must be at most ${maxLength} characters`,
    });
    return false;
  }

  return true;
}

function createRateLimiter({ windowMs, maxRequests }) {
  const attempts = new Map();
  const cleanupIntervalMs = Math.min(windowMs, 60 * 1000);
  let lastCleanupAt = 0;

  return (req, res, next) => {
    const key = req.socket.remoteAddress || "unknown";
    const now = Date.now();

    if (now - lastCleanupAt >= cleanupIntervalMs) {
      for (const [attemptKey, attemptValue] of attempts.entries()) {
        if (now >= attemptValue.resetAt) {
          attempts.delete(attemptKey);
        }
      }
      lastCleanupAt = now;
    }

    const attempt = attempts.get(key);

    if (!attempt || now >= attempt.resetAt) {
      attempts.set(key, {
        count: 1,
        resetAt: now + windowMs,
      });
      return next();
    }

    if (attempt.count >= maxRequests) {
      return res.status(429).json({
        message: "Too many requests. Please try again later.",
      });
    }

    attempt.count += 1;
    attempts.set(key, attempt);
    return next();
  };
}

const schoolLoginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
});

const teacherLoginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
});

const otpRequestLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
});

const otpVerifyLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  maxRequests: 10,
});

// Database connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

async function verifyDatabaseConnection() {
  await pool.query("SELECT 1");
}

// Public health check
app.get("/health", (req, res) => {
  res.status(200).json({
    message: "API process is running",
  });
});

// Database readiness check
app.get("/ready", async (req, res) => {
  try {
    await verifyDatabaseConnection();
    return res.status(200).json({
      message: "API is ready",
    });
  } catch (error) {
    return res.status(503).json({
      message: "API is not ready",
    });
  }
});

// JWT authentication middleware
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      message: "Authorization token required",
    });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.school_id = decoded.school_id;
    req.session_version = decoded.session_version;
    req.teacher_id = decoded.teacher_id;
    req.auth_role = decoded.role;
    req.parent_id = decoded.role === "parent" ? decoded.parent_id : undefined;
    next();
  } catch (error) {
    return res.status(401).json({
      message: "Invalid or expired token",
    });
  }
}

// Authorization guards
function requireSchoolAuth(req, res, next) {
  authMiddleware(req, res, async () => {
    if (
      req.auth_role !== "school" ||
      !Number.isInteger(Number(req.school_id)) ||
      Number(req.school_id) <= 0
    ) {
      return res.status(401).json({
        message: "School authentication required",
      });
    }

    try {
      const result = await pool.query(
        "SELECT session_version FROM schools WHERE school_id = $1",
        [req.school_id],
      );
      if (
        result.rows.length === 0 ||
        Number(result.rows[0].session_version) !==
          Number(req.session_version || 0)
      ) {
        return res.status(401).json({ message: "Invalid or expired token" });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  });
}

function requireTeacherAuth(req, res, next) {
  authMiddleware(req, res, async () => {
    if (
      req.auth_role !== "teacher" ||
      !Number.isInteger(Number(req.school_id)) ||
      Number(req.school_id) <= 0 ||
      !Number.isInteger(Number(req.teacher_id)) ||
      Number(req.teacher_id) <= 0
    ) {
      return res.status(401).json({
        message: "Teacher authentication required",
      });
    }

    try {
      const result = await pool.query(
        "SELECT is_active FROM teachers WHERE teacher_id = $1 AND school_id = $2",
        [req.teacher_id, req.school_id],
      );
      if (result.rows.length === 0 || !result.rows[0].is_active) {
        return res.status(401).json({ message: "Teacher account is inactive" });
      }
      next();
    } catch (error) {
      next(error);
    }
  });
}

function requireParentAuth(req, res, next) {
  authMiddleware(req, res, async () => {
    if (
      req.auth_role !== "parent" ||
      !Number.isInteger(Number(req.parent_id)) ||
      Number(req.parent_id) <= 0
    ) {
      return res.status(401).json({
        message: "Parent authentication required",
      });
    }

    try {
      const result = await pool.query(
        "SELECT status FROM parents WHERE parent_id = $1",
        [Number(req.parent_id)],
      );

      if (result.rows.length === 0 || result.rows[0].status !== "active") {
        return res.status(401).json({
          message: "Parent account is inactive or unavailable",
        });
      }

      return next();
    } catch (error) {
      return next(error);
    }
  });
}

async function requireActiveSchoolParent(parentId, schoolId) {
  const result = await pool.query(
    "SELECT 1 FROM school_parents WHERE parent_id = $1 AND school_id = $2 AND status = 'active'",
    [Number(parentId), Number(schoolId)],
  );
  return result.rows.length > 0;
}

app.get("/schools/me", requireSchoolAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT school_id, school_name, email, created_at FROM schools WHERE school_id = $1",
      [req.school_id],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "School not found",
      });
    }

    return res.status(200).json({
      school: result.rows[0],
    });
  } catch (error) {
    return next(error);
  }
});

app.patch(
  "/schools/me",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const hasSchoolName = Object.prototype.hasOwnProperty.call(
      req.body,
      "school_name",
    );
    const hasEmail = Object.prototype.hasOwnProperty.call(req.body, "email");

    if (!hasSchoolName && !hasEmail) {
      return res.status(400).json({
        message: "school_name or email is required",
      });
    }

    const fields = [];
    const values = [];

    if (hasSchoolName) {
      if (
        typeof req.body.school_name !== "string" ||
        req.body.school_name.trim() === ""
      ) {
        return res.status(400).json({ message: "School name is required" });
      }
      if (
        !requireMaxStringLength(res, "school_name", req.body.school_name, 100)
      )
        return;
      fields.push(`school_name = $${values.length + 1}`);
      values.push(req.body.school_name.trim());
    }

    if (hasEmail) {
      if (typeof req.body.email !== "string" || req.body.email.trim() === "") {
        return res.status(400).json({ message: "Email is required" });
      }
      const normalizedEmail = req.body.email.trim().toLowerCase();
      if (!requireMaxStringLength(res, "email", normalizedEmail, 255)) return;
      if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
        return res
          .status(400)
          .json({ message: "Please provide a valid email address" });
      }
      fields.push(`email = $${values.length + 1}`);
      values.push(normalizedEmail);
    }

    values.push(req.school_id);

    try {
      const result = await pool.query(
        `UPDATE schools SET ${fields.join(", ")} WHERE school_id = $${values.length}
       RETURNING school_id, school_name, email, created_at`,
        values,
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "School not found" });
      }

      return res.status(200).json({
        message: "School profile updated successfully",
        school: result.rows[0],
      });
    } catch (error) {
      if (error.code === "23505") {
        return res.status(409).json({ message: "Email already exists" });
      }
      return next(error);
    }
  },
);

app.post(
  "/schools/me/password",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { current_password, new_password } = req.body;

    if (
      typeof current_password !== "string" ||
      typeof new_password !== "string" ||
      !current_password ||
      !new_password
    ) {
      return res.status(400).json({
        message: "current_password and new_password are required",
      });
    }

    if (new_password.length < 8) {
      return res
        .status(400)
        .json({ message: "Password must be at least 8 characters" });
    }

    try {
      const schoolResult = await pool.query(
        "SELECT school_id, password_hash, session_version FROM schools WHERE school_id = $1",
        [req.school_id],
      );

      if (schoolResult.rows.length === 0) {
        return res.status(404).json({ message: "School not found" });
      }

      const school = schoolResult.rows[0];
      const passwordMatches = await bcrypt.compare(
        current_password,
        school.password_hash,
      );
      if (!passwordMatches) {
        return res
          .status(400)
          .json({ message: "Current password is incorrect" });
      }

      const passwordHash = await bcrypt.hash(new_password, 10);
      const result = await pool.query(
        "UPDATE schools SET password_hash = $1, session_version = session_version + 1 WHERE school_id = $2 RETURNING session_version",
        [passwordHash, req.school_id],
      );

      const token = jwt.sign(
        {
          school_id: school.school_id,
          role: "school",
          session_version: result.rows[0].session_version,
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" },
      );

      return res.status(200).json({
        message: "Password updated successfully",
        token,
        school_id: school.school_id,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.post("/schools", requireJsonBody, async (req, res, next) => {
  const { school_name, email, password } = req.body;
  const normalizedEmail =
    typeof email === "string" ? email.trim().toLowerCase() : "";

  // Validate required fields
  if (
    typeof school_name !== "string" ||
    typeof email !== "string" ||
    typeof password !== "string" ||
    school_name.trim() === "" ||
    normalizedEmail === "" ||
    password.trim() === ""
  ) {
    return res.status(400).json({
      message: "school_name, email, and password are required",
    });
  }

  if (
    !requireMaxStringLength(res, "school_name", school_name, 100) ||
    !requireMaxStringLength(res, "email", email, 255)
  ) {
    return;
  }

  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
    return res.status(400).json({
      message: "Please provide a valid email address",
    });
  }

  if (password.length < 8) {
    return res.status(400).json({
      message: "Password must be at least 8 characters",
    });
  }

  try {
    // Hash password
    const passwordHash = await bcrypt.hash(password, 10);

    // Create school
    const result = await pool.query(
      "INSERT INTO schools (school_name, email, password_hash) VALUES ($1, $2, $3) RETURNING school_id, session_version",
      [school_name.trim(), normalizedEmail, passwordHash],
    );

    const schoolId = result.rows[0].school_id;
    const token = jwt.sign(
      {
        school_id: schoolId,
        role: "school",
        session_version: result.rows[0].session_version,
      },
      process.env.JWT_SECRET,
      { expiresIn: "7d" },
    );

    return res.status(201).json({
      message: "School account created successfully",
      token,
      school_id: schoolId,
    });
  } catch (error) {
    // Handle duplicate email
    if (error.code === "23505") {
      return res.status(409).json({
        message: "Email already exists",
      });
    }

    return next(error);
  }
});

app.post(
  "/schools/login",
  schoolLoginLimiter,
  requireJsonBody,
  async (req, res, next) => {
    const { email, password } = req.body;
    const normalizedEmail =
      typeof email === "string" ? email.trim().toLowerCase() : "";

    // Validate credentials
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      normalizedEmail === "" ||
      password.trim() === ""
    ) {
      return res.status(400).json({
        message: "email and password are required",
      });
    }

    try {
      // Find school
      const result = await pool.query(
        "SELECT school_id, password_hash, session_version FROM schools WHERE email = $1",
        [normalizedEmail],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          code: "SCHOOL_NOT_REGISTERED",
          message:
            "School not registered yet. Please register your school first.",
        });
      }

      // Verify password
      const school = result.rows[0];
      const passwordMatches = await bcrypt.compare(
        password,
        school.password_hash,
      );

      if (!passwordMatches) {
        return res.status(401).json({
          message: "Invalid credentials",
        });
      }

      // Issue token
      const token = jwt.sign(
        {
          school_id: school.school_id,
          role: "school",
          session_version: school.session_version,
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" },
      );

      return res.status(200).json({
        message: "Login successful",
        token,
        school_id: school.school_id,
      });
    } catch (error) {
      return next(error);
    }
  },
);

function hashResetValue(value) {
  return crypto
    .createHash("sha256")
    .update(`${value}:${process.env.JWT_SECRET}`)
    .digest("hex");
}

function resetOtpMessage() {
  return "If the email is registered, a password reset code will be sent.";
}

function setResetCookie(res, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `school_reset_token=${token}; HttpOnly; SameSite=Strict; Max-Age=600${secure}; Path=/schools/password-reset`,
  );
}

function getResetCookie(req) {
  const header = req.headers.cookie || "";
  const match = header.match(/(?:^|;\s*)school_reset_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

app.post(
  "/schools/password-reset/request",
  otpRequestLimiter,
  requireJsonBody,
  async (req, res, next) => {
    const email =
      typeof req.body.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    if (!/^\S+@\S+\.\S+$/.test(email))
      return res.status(400).json({ message: "Enter a valid email address." });
    const developmentOtpEnabled = canReturnDevelopmentOtp();
    if (!isEmailDeliveryConfigured() && !developmentOtpEnabled)
      return res
        .status(503)
        .json({ message: "Password recovery email is currently unavailable." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const school = await client.query(
        "SELECT school_id FROM schools WHERE email = $1",
        [email],
      );
      if (school.rows.length === 0) {
        await client.query("COMMIT");
        return res.status(200).json({ message: resetOtpMessage() });
      }
      const existing = await client.query(
        "SELECT last_sent_at FROM school_password_reset_challenges WHERE school_id = $1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
        [school.rows[0].school_id],
      );
      if (
        existing.rows.length &&
        Date.now() - new Date(existing.rows[0].last_sent_at).getTime() < 60000
      ) {
        await client.query("ROLLBACK");
        return res
          .status(429)
          .json({
            message: "A reset code was sent recently. Please try again later.",
          });
      }
      const otp = String(crypto.randomInt(100000, 1000000));
      await client.query(
        "UPDATE school_password_reset_challenges SET consumed_at = now() WHERE school_id = $1 AND consumed_at IS NULL",
        [school.rows[0].school_id],
      );
      const challenge = await client.query(
        "INSERT INTO school_password_reset_challenges (school_id, otp_hash, expires_at, attempts_remaining) VALUES ($1, $2, now() + interval '5 minutes', 5) RETURNING challenge_id",
        [school.rows[0].school_id, hashResetValue(otp)],
      );
      if (!developmentOtpEnabled) {
        await sendPasswordResetEmail({ to: email, otp });
      }
      await client.query("COMMIT");
      return res.status(200).json({
        message: resetOtpMessage(),
        challenge_id: challenge.rows[0].challenge_id,
        expires_in_seconds: 300,
        ...(developmentOtpEnabled ? { otp } : {}),
      });
    } catch (error) {
      await client.query("ROLLBACK");
      return next(error);
    } finally {
      client.release();
    }
  },
);

app.post(
  "/schools/password-reset/verify",
  otpVerifyLimiter,
  requireJsonBody,
  async (req, res, next) => {
    const email =
      typeof req.body.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    const otp = typeof req.body.otp === "string" ? req.body.otp : "";
    if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(otp))
      return res
        .status(400)
        .json({ message: "Email and a valid 6-digit code are required." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        "SELECT c.challenge_id, c.school_id, c.otp_hash, c.attempts_remaining FROM school_password_reset_challenges c INNER JOIN schools s ON s.school_id = c.school_id WHERE s.email = $1 AND c.consumed_at IS NULL AND c.verified_at IS NULL AND c.expires_at > now() ORDER BY c.created_at DESC LIMIT 1 FOR UPDATE",
        [email],
      );
      if (!result.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(401)
          .json({ message: "Invalid or expired reset code." });
      }
      const challenge = result.rows[0];
      if (challenge.attempts_remaining <= 0) {
        await client.query("ROLLBACK");
        return res
          .status(401)
          .json({ message: "Invalid or expired reset code." });
      }
      if (hashResetValue(otp) !== challenge.otp_hash) {
        await client.query(
          "UPDATE school_password_reset_challenges SET attempts_remaining = attempts_remaining - 1 WHERE challenge_id = $1 AND attempts_remaining > 0",
          [challenge.challenge_id],
        );
        await client.query("COMMIT");
        return res
          .status(401)
          .json({ message: "Invalid or expired reset code." });
      }
      const resetToken = crypto.randomBytes(32).toString("hex");
      await client.query(
        "UPDATE school_password_reset_challenges SET verified_at = now(), reset_token_hash = $1, reset_expires_at = now() + interval '10 minutes' WHERE challenge_id = $2 AND consumed_at IS NULL AND verified_at IS NULL",
        [hashResetValue(resetToken), challenge.challenge_id],
      );
      await client.query("COMMIT");
      setResetCookie(res, resetToken);
      return res
        .status(200)
        .json({
          ...(process.env.NODE_ENV === "production"
            ? {}
            : { reset_token: resetToken }),
          expires_in_seconds: 600,
        });
    } catch (error) {
      await client.query("ROLLBACK");
      return next(error);
    } finally {
      client.release();
    }
  },
);

app.post(
  "/schools/password-reset/complete",
  requireJsonBody,
  async (req, res, next) => {
    const resetToken =
      typeof req.body.reset_token === "string"
        ? req.body.reset_token
        : getResetCookie(req);
    const password =
      typeof req.body.password === "string" ? req.body.password : "";
    if (!resetToken || password.length < 8)
      return res
        .status(400)
        .json({
          message:
            "A reset token and password of at least 8 characters are required.",
        });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const challenge = await client.query(
        "SELECT challenge_id, school_id FROM school_password_reset_challenges WHERE reset_token_hash = $1 AND consumed_at IS NULL AND reset_expires_at > now() FOR UPDATE",
        [hashResetValue(resetToken)],
      );
      if (!challenge.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(401)
          .json({ message: "Reset authorization is invalid or expired." });
      }
      const passwordHash = await bcrypt.hash(password, 10);
      await client.query(
        "UPDATE schools SET password_hash = $1, session_version = session_version + 1 WHERE school_id = $2",
        [passwordHash, challenge.rows[0].school_id],
      );
      await client.query(
        "UPDATE school_password_reset_challenges SET consumed_at = now() WHERE challenge_id = $1",
        [challenge.rows[0].challenge_id],
      );
      await client.query("COMMIT");
      return res.status(200).json({ message: "Password reset successfully." });
    } catch (error) {
      await client.query("ROLLBACK");
      return next(error);
    } finally {
      client.release();
    }
  },
);

app.post(
  "/teachers/login",
  teacherLoginLimiter,
  requireJsonBody,
  async (req, res, next) => {
    const { school_id, email, password } = req.body;

    // Validate credentials
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      email.trim() === "" ||
      password.trim() === ""
    ) {
      return res.status(400).json({
        message: "email and password are required",
      });
    }

    if (
      school_id !== undefined &&
      (!Number.isInteger(Number(school_id)) || Number(school_id) <= 0)
    ) {
      return res.status(400).json({
        message: "school_id must be a positive integer",
      });
    }

    try {
      let result;
      if (school_id !== undefined) {
        result = await pool.query(
          "SELECT t.teacher_id, t.school_id, t.password_hash, t.first_name, t.last_name, t.email, s.school_name FROM teachers t INNER JOIN schools s ON t.school_id = s.school_id WHERE t.school_id = $1 AND t.email = $2 AND t.is_active = TRUE",
          [Number(school_id), email.trim().toLowerCase()],
        );
      } else {
        result = await pool.query(
          "SELECT t.teacher_id, t.school_id, t.password_hash, t.first_name, t.last_name, t.email, s.school_name FROM teachers t INNER JOIN schools s ON t.school_id = s.school_id WHERE t.email = $1 AND t.is_active = TRUE",
          [email.trim().toLowerCase()],
        );
      }

      if (result.rows.length === 0) {
        return res.status(401).json({
          message: "Invalid credentials",
        });
      }

      if (result.rows.length > 1) {
        return res.status(400).json({
          message:
            "Multiple schools found with this email. Please provide school_id.",
        });
      }

      // Verify password
      const teacher = result.rows[0];
      const passwordMatches = await bcrypt.compare(
        password,
        teacher.password_hash,
      );

      if (!passwordMatches) {
        return res.status(401).json({
          message: "Invalid credentials",
        });
      }

      // Issue teacher token
      const token = jwt.sign(
        {
          school_id: teacher.school_id,
          teacher_id: teacher.teacher_id,
          role: "teacher",
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" },
      );

      return res.status(200).json({
        message: "Login successful",
        token,
        school_id: teacher.school_id,
        teacher_id: teacher.teacher_id,
        teacher: {
          teacher_id: teacher.teacher_id,
          school_id: teacher.school_id,
          first_name: teacher.first_name,
          last_name: teacher.last_name,
          email: teacher.email,
          school_name: teacher.school_name,
        },
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.get("/teachers/me", requireTeacherAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT t.teacher_id, t.school_id, t.first_name, t.last_name, t.email, t.is_active, s.school_name FROM teachers t INNER JOIN schools s ON t.school_id = s.school_id WHERE t.teacher_id = $1 AND t.school_id = $2",
      [req.teacher_id, req.school_id],
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: "Teacher not found" });
    }
    return res.status(200).json({ teacher: result.rows[0] });
  } catch (error) {
    return next(error);
  }
});

app.get("/teacher/classrooms", requireTeacherAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT c.classroom_id, c.school_id, c.class_name, c.grade_name, c.section_name, c.created_at,
              COUNT(s.student_id)::int AS student_count
       FROM classrooms c
       LEFT JOIN students s ON s.classroom_id = c.classroom_id
       WHERE c.school_id = $1 AND c.teacher_id = $2
       GROUP BY c.classroom_id, c.school_id, c.class_name, c.grade_name, c.section_name, c.created_at
       ORDER BY c.grade_name ASC, c.section_name ASC, c.class_name ASC`,
      [req.school_id, req.teacher_id],
    );
    return res.status(200).json({ classrooms: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get(
  "/teacher/classrooms/:classroom_id",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "classroom_id")) return;
    try {
      const result = await pool.query(
        `SELECT c.classroom_id, c.school_id, c.class_name, c.grade_name, c.section_name, c.created_at,
              COUNT(s.student_id)::int AS student_count
       FROM classrooms c
       LEFT JOIN students s ON s.classroom_id = c.classroom_id
       WHERE c.classroom_id = $1 AND c.school_id = $2 AND c.teacher_id = $3
       GROUP BY c.classroom_id, c.school_id, c.class_name, c.grade_name, c.section_name, c.created_at`,
        [req.params.classroom_id, req.school_id, req.teacher_id],
      );
      if (result.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Classroom not found or not assigned to you" });
      }
      return res.status(200).json({ classroom: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/teacher/classrooms/:classroom_id/students",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "classroom_id")) return;
    try {
      const classroomCheck = await pool.query(
        "SELECT classroom_id FROM classrooms WHERE classroom_id = $1 AND school_id = $2 AND teacher_id = $3",
        [req.params.classroom_id, req.school_id, req.teacher_id],
      );
      if (classroomCheck.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Classroom not found or not assigned to you" });
      }
      const result = await pool.query(
        "SELECT student_id, classroom_id, roll_number, first_name, last_name, is_flagged, parent_contact_unavailable, created_at FROM students WHERE classroom_id = $1 ORDER BY roll_number ASC, created_at ASC",
        [req.params.classroom_id],
      );
      return res.status(200).json({ students: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.get("/teacher/students", requireTeacherAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT s.student_id, s.classroom_id, s.roll_number, s.first_name, s.last_name, s.is_flagged, s.parent_contact_unavailable, s.created_at,
              c.class_name, c.grade_name, c.section_name
       FROM students s
       INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
       WHERE c.school_id = $1 AND c.teacher_id = $2
       ORDER BY c.grade_name ASC, c.section_name ASC, s.roll_number ASC, s.first_name ASC`,
      [req.school_id, req.teacher_id],
    );
    return res.status(200).json({ students: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get(
  "/teacher/students/:student_id",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      const result = await pool.query(
        `SELECT s.student_id, s.classroom_id, s.roll_number, s.first_name, s.last_name, s.is_flagged, s.parent_contact_unavailable, s.created_at,
              c.class_name, c.grade_name, c.section_name
       FROM students s
       INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
       WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3`,
        [req.params.student_id, req.school_id, req.teacher_id],
      );
      if (result.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Student not found or not assigned to you" });
      }

      const parentContacts = await pool.query(
        `SELECT p.phone_number, sp.relationship
       FROM student_parents sp
       INNER JOIN parents p ON p.parent_id = sp.parent_id
       INNER JOIN students s ON s.student_id = sp.student_id
       INNER JOIN classrooms c ON c.classroom_id = s.classroom_id
       INNER JOIN school_parents shp ON shp.parent_id = sp.parent_id AND shp.school_id = c.school_id
       WHERE sp.student_id = $1
         AND c.school_id = $2
         AND c.teacher_id = $3
         AND sp.status = 'verified'
         AND shp.status = 'active'
         AND p.status = 'active'
       ORDER BY sp.created_at ASC`,
        [req.params.student_id, req.school_id, req.teacher_id],
      );

      return res.status(200).json({
        student: {
          ...result.rows[0],
          parent_contacts: parentContacts.rows,
        },
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/teacher/students/:student_id/hb-tests",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      const studentCheck = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3",
        [req.params.student_id, req.school_id, req.teacher_id],
      );
      if (studentCheck.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Student not found or not assigned to you" });
      }
      const result = await pool.query(
        "SELECT test_id, student_id, test_date, hb_level, recorded_by, created_at FROM hb_tests WHERE student_id = $1 ORDER BY test_date DESC, created_at DESC",
        [req.params.student_id],
      );
      return res.status(200).json({ hb_tests: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.get("/teacher/hb-tests", requireTeacherAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT h.test_id, h.student_id, h.test_date, h.hb_level, h.recorded_by, h.created_at,
              s.first_name, s.last_name, s.roll_number,
              c.classroom_id, c.class_name, c.grade_name, c.section_name
       FROM hb_tests h
       INNER JOIN students s ON h.student_id = s.student_id
       INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
       WHERE c.school_id = $1 AND c.teacher_id = $2
       ORDER BY h.test_date DESC, h.created_at DESC, s.last_name ASC, s.first_name ASC`,
      [req.school_id, req.teacher_id],
    );
    return res.status(200).json({ hb_tests: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get(
  "/teacher/students/:student_id/tablet-courses",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      const studentCheck = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3",
        [req.params.student_id, req.school_id, req.teacher_id],
      );
      if (studentCheck.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Student not found or not assigned to you" });
      }
      const result = await pool.query(
        "SELECT course_id, student_id, test_id, start_date, end_date, created_at FROM tablet_courses WHERE student_id = $1 ORDER BY start_date DESC, created_at DESC",
        [req.params.student_id],
      );
      return res.status(200).json({ tablet_courses: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/teacher/students/:student_id/tablet-doses",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      const studentCheck = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3",
        [req.params.student_id, req.school_id, req.teacher_id],
      );
      if (studentCheck.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Student not found or not assigned to you" });
      }
      const result = await pool.query(
        `SELECT td.dose_id, td.course_id, td.scheduled_date, td.status, td.taken_at, td.reported_by, tc.start_date, tc.end_date
       FROM tablet_doses td
       INNER JOIN tablet_courses tc ON td.course_id = tc.course_id
       WHERE tc.student_id = $1
       ORDER BY td.scheduled_date ASC, td.created_at ASC`,
        [req.params.student_id],
      );
      return res.status(200).json({ tablet_doses: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.get("/teacher/tablet-doses", requireTeacherAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT td.dose_id, td.course_id, td.scheduled_date, td.status, td.taken_at, td.reported_by,
              tc.start_date, tc.end_date,
              s.student_id, s.first_name, s.last_name, s.roll_number,
              c.classroom_id, c.class_name, c.grade_name, c.section_name
       FROM tablet_doses td
       INNER JOIN tablet_courses tc ON td.course_id = tc.course_id
       INNER JOIN students s ON tc.student_id = s.student_id
       INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
       WHERE c.school_id = $1 AND c.teacher_id = $2
       ORDER BY td.scheduled_date ASC, s.last_name ASC, s.first_name ASC`,
      [req.school_id, req.teacher_id],
    );
    return res.status(200).json({ tablet_doses: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.post(
  "/teacher/tablet-doses/:dose_id/take",
  requireTeacherAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "dose_id")) return;
    try {
      const dose = await pool.query(
        `SELECT td.status
       FROM tablet_doses td
       INNER JOIN tablet_courses tc ON tc.course_id = td.course_id
       INNER JOIN students s ON s.student_id = tc.student_id
       INNER JOIN classrooms c ON c.classroom_id = s.classroom_id
       WHERE td.dose_id = $1 AND c.school_id = $2 AND c.teacher_id = $3`,
        [
          Number(req.params.dose_id),
          Number(req.school_id),
          Number(req.teacher_id),
        ],
      );

      if (dose.rows.length === 0) {
        return res
          .status(404)
          .json({ message: "Tablet dose not found or not assigned to you." });
      }

      if (dose.rows[0].status !== "scheduled") {
        return res
          .status(409)
          .json({ message: "Tablet dose has already been taken." });
      }

      // The current schema only permits a parent ID in reported_by, so do not
      // mutate the dose or misattribute a teacher action until that contract is
      // resolved at the schema/product level.
      return res.status(409).json({
        message:
          "Teacher dose recording is unavailable until the dose attribution schema supports teacher reporters",
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/teachers",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { first_name, last_name, email, password } = req.body;
    const normalizedEmail =
      typeof email === "string" ? email.trim().toLowerCase() : "";

    // Validate required fields
    if (
      typeof first_name !== "string" ||
      typeof last_name !== "string" ||
      typeof email !== "string" ||
      typeof password !== "string" ||
      first_name.trim() === "" ||
      last_name.trim() === "" ||
      normalizedEmail === "" ||
      password.trim() === ""
    ) {
      return res.status(400).json({
        message: "first_name, last_name, email, and password are required",
      });
    }

    if (
      !requireMaxStringLength(res, "first_name", first_name, 50) ||
      !requireMaxStringLength(res, "last_name", last_name, 50) ||
      !requireMaxStringLength(res, "email", email, 255)
    ) {
      return;
    }

    try {
      // Hash password
      const passwordHash = await bcrypt.hash(password, 10);

      // Create teacher
      await pool.query(
        "INSERT INTO teachers (school_id, first_name, last_name, email, password_hash, is_active) VALUES ($1, $2, $3, $4, $5, TRUE)",
        [
          req.school_id,
          first_name.trim(),
          last_name.trim(),
          normalizedEmail,
          passwordHash,
        ],
      );

      return res.status(201).json({
        message: "Teacher created successfully",
      });
    } catch (error) {
      // Handle duplicate email within school
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Email already exists",
        });
      }

      return next(error);
    }
  },
);

app.get("/teachers", requireSchoolAuth, async (req, res, next) => {
  try {
    // Fetch school teachers
    const result = await pool.query(
      "SELECT teacher_id, first_name, last_name, email, is_active, created_at FROM teachers WHERE school_id = $1 ORDER BY created_at DESC",
      [req.school_id],
    );

    // Return safe fields
    return res.status(200).json({
      teachers: result.rows,
    });
  } catch (error) {
    return next(error);
  }
});

app.get("/teachers/:teacher_id", requireSchoolAuth, async (req, res, next) => {
  if (!requirePositiveIntegerParam(req, res, "teacher_id")) return;

  try {
    // Fetch teacher
    const result = await pool.query(
      "SELECT teacher_id, first_name, last_name, email, is_active, created_at FROM teachers WHERE teacher_id = $1 AND school_id = $2",
      [req.params.teacher_id, req.school_id],
    );

    // Handle missing teacher
    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "Teacher not found",
      });
    }

    // Return safe fields
    return res.status(200).json({
      teacher: result.rows[0],
    });
  } catch (error) {
    return next(error);
  }
});

app.patch(
  "/teachers/:teacher_id",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "teacher_id")) return;
    const allowedFields = ["first_name", "last_name", "email"];
    const updates = [];
    const values = [];

    // Validate update fields
    for (const field of allowedFields) {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        const value = req.body[field];

        if (typeof value !== "string" || value.trim() === "") {
          return res.status(400).json({
            message: "Updates must be non-empty strings",
          });
        }

        const maxLength = field === "email" ? 255 : 50;
        if (!requireMaxStringLength(res, field, value, maxLength)) return;

        values.push(
          field === "email" ? value.trim().toLowerCase() : value.trim(),
        );
        updates.push(`${field} = $${values.length}`);
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({
        message: "At least one valid field is required",
      });
    }

    try {
      // Update teacher
      values.push(req.params.teacher_id, req.school_id);
      const result = await pool.query(
        `UPDATE teachers SET ${updates.join(", ")} WHERE teacher_id = $${
          values.length - 1
        } AND school_id = $${values.length} RETURNING teacher_id, first_name, last_name, email, is_active, created_at`,
        values,
      );

      // Handle missing teacher
      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Teacher not found",
        });
      }

      // Return safe fields
      return res.status(200).json({
        teacher: result.rows[0],
      });
    } catch (error) {
      // Handle duplicate email within school
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Email already exists",
        });
      }

      return next(error);
    }
  },
);

app.patch(
  "/teachers/:teacher_id/status",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "teacher_id")) return;
    if (typeof req.body.is_active !== "boolean") {
      return res.status(400).json({ message: "is_active must be a boolean" });
    }
    try {
      const result = await pool.query(
        "UPDATE teachers SET is_active = $1 WHERE teacher_id = $2 AND school_id = $3 RETURNING teacher_id, first_name, last_name, email, is_active, created_at",
        [req.body.is_active, req.params.teacher_id, req.school_id],
      );
      if (result.rows.length === 0)
        return res.status(404).json({ message: "Teacher not found" });
      return res.status(200).json({ teacher: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/classrooms",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { class_name, grade_name, section_name, teacher_id } = req.body;
    const grade = typeof grade_name === "string" ? grade_name.trim() : "";
    const section =
      typeof section_name === "string" ? section_name.trim().toUpperCase() : "";
    if (grade_name !== undefined || section_name !== undefined) {
      if (!grade || !section)
        return res
          .status(400)
          .json({ message: "Choose both a class and section." });
      if (!SUPPORTED_GRADES.includes(grade))
        return res.status(400).json({ message: "Choose a supported class." });
      if (section.length > 20 || !/^[A-Z0-9][A-Z0-9 ._-]*$/.test(section))
        return res.status(400).json({ message: "Enter a valid section." });
    }

    // Validate required fields
    if (
      (!grade || !section) &&
      (typeof class_name !== "string" || class_name.trim() === "")
    ) {
      return res.status(400).json({
        message: "class_name is required",
      });
    }

    if (
      class_name !== undefined &&
      !requireMaxStringLength(res, "class_name", class_name, 50)
    )
      return;

    // Validate optional teacher
    if (
      teacher_id !== undefined &&
      (!Number.isInteger(Number(teacher_id)) || Number(teacher_id) <= 0)
    ) {
      return res.status(400).json({
        message: "teacher_id must be a valid teacher ID",
      });
    }

    try {
      const assignedTeacherId =
        teacher_id === undefined ? null : Number(teacher_id);

      // Verify teacher ownership
      if (assignedTeacherId !== null) {
        const teacherResult = await pool.query(
          "SELECT teacher_id, is_active FROM teachers WHERE teacher_id = $1 AND school_id = $2",
          [assignedTeacherId, req.school_id],
        );

        if (teacherResult.rows.length === 0) {
          return res.status(400).json({
            message: "teacher_id must belong to this school",
          });
        }
        if (!teacherResult.rows[0].is_active) {
          return res
            .status(400)
            .json({ message: "Cannot assign an inactive teacher" });
        }
      }

      // Create classroom
      const result = await pool.query(
        "INSERT INTO classrooms (school_id, teacher_id, class_name, grade_name, section_name) VALUES ($1, $2, $3, $4, $5) RETURNING classroom_id, school_id, teacher_id, class_name, grade_name, section_name, created_at",
        [
          req.school_id,
          assignedTeacherId,
          grade && section ? `${grade} - ${section}` : class_name.trim(),
          grade || null,
          section || null,
        ],
      );

      // Return classroom
      return res.status(201).json({
        classroom: result.rows[0],
      });
    } catch (error) {
      // Handle duplicate class name within school
      if (error.code === "23505") {
        return res.status(409).json({
          message:
            grade && section
              ? "That class and section already exists."
              : "Class name already exists",
        });
      }

      return next(error);
    }
  },
);

app.get("/classrooms", requireSchoolAuth, async (req, res, next) => {
  try {
    // Fetch school classrooms
    const result = await pool.query(
      "SELECT classroom_id, class_name, grade_name, section_name, teacher_id, created_at FROM classrooms WHERE school_id = $1 ORDER BY created_at DESC",
      [req.school_id],
    );

    return res.status(200).json({
      classrooms: result.rows,
    });
  } catch (error) {
    return next(error);
  }
});

app.get(
  "/classrooms/:classroom_id",
  requireSchoolAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "classroom_id")) return;
    try {
      // Fetch classroom
      const result = await pool.query(
        "SELECT classroom_id, class_name, grade_name, section_name, teacher_id, created_at FROM classrooms WHERE classroom_id = $1 AND school_id = $2",
        [req.params.classroom_id, req.school_id],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Classroom not found",
        });
      }

      return res.status(200).json({
        classroom: result.rows[0],
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.patch(
  "/classrooms/:classroom_id",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "classroom_id")) return;
    try {
      // Verify classroom ownership
      const classroomResult = await pool.query(
        "SELECT classroom_id, class_name, grade_name, section_name, teacher_id FROM classrooms WHERE classroom_id = $1 AND school_id = $2",
        [req.params.classroom_id, req.school_id],
      );

      if (classroomResult.rows.length === 0) {
        return res.status(404).json({
          message: "Classroom not found",
        });
      }

      const existingClassroom = classroomResult.rows[0];
      const updates = [];
      const values = [];

      const hasGrade = Object.prototype.hasOwnProperty.call(
        req.body,
        "grade_name",
      );
      const hasSection = Object.prototype.hasOwnProperty.call(
        req.body,
        "section_name",
      );

      if (hasGrade || hasSection) {
        const grade = hasGrade
          ? typeof req.body.grade_name === "string"
            ? req.body.grade_name.trim()
            : ""
          : existingClassroom.grade_name || "";
        const section = hasSection
          ? typeof req.body.section_name === "string"
            ? req.body.section_name.trim().toUpperCase()
            : ""
          : existingClassroom.section_name || "";

        if (
          !grade ||
          !section ||
          !SUPPORTED_GRADES.includes(grade) ||
          section.length > 20 ||
          !/^[A-Z0-9][A-Z0-9 ._-]*$/.test(section)
        ) {
          return res
            .status(400)
            .json({ message: "Choose a valid class and section." });
        }

        values.push(grade);
        updates.push(`grade_name = $${values.length}`);
        values.push(section);
        updates.push(`section_name = $${values.length}`);
        values.push(`${grade} - ${section}`);
        updates.push(`class_name = $${values.length}`);
      } else if (Object.prototype.hasOwnProperty.call(req.body, "class_name")) {
        const { class_name } = req.body;
        if (typeof class_name !== "string" || class_name.trim() === "") {
          return res.status(400).json({
            message: "class_name must be a non-empty string",
          });
        }
        if (!requireMaxStringLength(res, "class_name", class_name, 50)) return;
        values.push(class_name.trim());
        updates.push(`class_name = $${values.length}`);
      }

      if (Object.prototype.hasOwnProperty.call(req.body, "teacher_id")) {
        const { teacher_id } = req.body;
        if (
          teacher_id !== null &&
          (!Number.isInteger(Number(teacher_id)) || Number(teacher_id) <= 0)
        ) {
          return res.status(400).json({
            message: "teacher_id must be null or a valid teacher ID",
          });
        }

        if (teacher_id !== null) {
          const teacherResult = await pool.query(
            "SELECT teacher_id, is_active FROM teachers WHERE teacher_id = $1 AND school_id = $2",
            [Number(teacher_id), req.school_id],
          );

          if (teacherResult.rows.length === 0) {
            return res.status(400).json({
              message: "teacher_id must belong to this school",
            });
          }
          if (!teacherResult.rows[0].is_active) {
            return res
              .status(400)
              .json({ message: "Cannot assign an inactive teacher" });
          }
        }

        values.push(teacher_id === null ? null : Number(teacher_id));
        updates.push(`teacher_id = $${values.length}`);
      }

      if (updates.length === 0) {
        return res.status(400).json({
          message: "At least one valid field is required",
        });
      }

      // Update classroom
      values.push(req.params.classroom_id, req.school_id);
      const result = await pool.query(
        `UPDATE classrooms SET ${updates.join(", ")} WHERE classroom_id = $${
          values.length - 1
        } AND school_id = $${values.length} RETURNING classroom_id, class_name, grade_name, section_name, teacher_id, created_at`,
        values,
      );

      return res.status(200).json({
        classroom: result.rows[0],
      });
    } catch (error) {
      // Handle duplicate class name within school
      if (error.code === "23505") {
        return res.status(409).json({
          message: "That class and section already exists.",
        });
      }

      return next(error);
    }
  },
);

app.delete(
  "/classrooms/:classroom_id",
  requireSchoolAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "classroom_id")) return;
    try {
      // Delete classroom
      const result = await pool.query(
        "DELETE FROM classrooms WHERE classroom_id = $1 AND school_id = $2 RETURNING classroom_id",
        [req.params.classroom_id, req.school_id],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Classroom not found",
        });
      }

      return res.status(200).json({
        message: "Classroom deleted successfully",
      });
    } catch (error) {
      if (error.code === "23503") {
        return res.status(409).json({
          message: "Cannot delete classroom with related records",
        });
      }

      return next(error);
    }
  },
);

app.get(
  "/classrooms/:classroom_id/students",
  requireSchoolAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "classroom_id")) return;
    try {
      const classroomResult = await pool.query(
        "SELECT classroom_id FROM classrooms WHERE classroom_id = $1 AND school_id = $2",
        [req.params.classroom_id, req.school_id],
      );
      if (classroomResult.rows.length === 0)
        return res.status(404).json({ message: "Classroom not found" });
      const result = await pool.query(
        "SELECT student_id, classroom_id, roll_number, first_name, last_name, is_flagged, created_at FROM students WHERE classroom_id = $1 ORDER BY roll_number ASC, created_at ASC",
        [req.params.classroom_id],
      );
      return res.status(200).json({ students: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/students",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const {
      classroom_id,
      roll_number,
      first_name,
      last_name,
      parent_phone,
      relationship,
      relationship_description,
      parent_contact_unavailable,
    } = req.body;

    // Validate required fields
    if (
      !Number.isInteger(Number(classroom_id)) ||
      Number(classroom_id) <= 0 ||
      !Number.isInteger(Number(roll_number)) ||
      Number(roll_number) <= 0 ||
      typeof first_name !== "string" ||
      typeof last_name !== "string" ||
      first_name.trim() === "" ||
      last_name.trim() === ""
    ) {
      return res.status(400).json({
        message:
          "classroom_id, positive roll_number, first_name, and last_name are required",
      });
    }

    const contactUnavailable = parent_contact_unavailable === true;
    const hasParentDetails =
      parent_phone !== undefined &&
      parent_phone !== null &&
      String(parent_phone).trim() !== "";
    if (!contactUnavailable && !hasParentDetails) {
      return res
        .status(400)
        .json({
          message:
            "Parent/guardian contact is required, or select contact unavailable.",
        });
    }
    if (
      contactUnavailable &&
      (hasParentDetails ||
        relationship !== undefined ||
        relationship_description !== undefined)
    ) {
      return res
        .status(400)
        .json({
          message:
            "Remove parent details when contact unavailable is selected.",
        });
    }
    if (hasParentDetails && !isValidPhoneNumber(parent_phone)) {
      return res
        .status(400)
        .json({ message: phoneValidationMessage(parent_phone) });
    }
    if (
      hasParentDetails &&
      !["Mother", "Father", "Guardian", "Other"].includes(relationship)
    ) {
      return res
        .status(400)
        .json({
          message:
            "Choose Mother, Father, Guardian, or Other as the relationship.",
        });
    }
    if (
      relationship === "Other" &&
      (typeof relationship_description !== "string" ||
        relationship_description.trim() === "" ||
        relationship_description.trim().length > 30)
    ) {
      return res
        .status(400)
        .json({
          message:
            "Enter an Other relationship description of 30 characters or fewer.",
        });
    }
    if (
      relationship !== "Other" &&
      relationship_description !== undefined &&
      relationship_description !== null &&
      String(relationship_description).trim() !== ""
    ) {
      return res
        .status(400)
        .json({
          message:
            "Relationship description is only used when Other is selected.",
        });
    }

    if (
      !requireMaxStringLength(res, "first_name", first_name, 50) ||
      !requireMaxStringLength(res, "last_name", last_name, 50)
    ) {
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Verify classroom ownership
      const classroomResult = await client.query(
        "SELECT classroom_id FROM classrooms WHERE classroom_id = $1 AND school_id = $2",
        [Number(classroom_id), req.school_id],
      );

      if (classroomResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          message: "Classroom not found",
        });
      }

      // Create student
      const result = await client.query(
        "INSERT INTO students (classroom_id, roll_number, first_name, last_name, parent_contact_unavailable) VALUES ($1, $2, $3, $4, $5) RETURNING student_id, classroom_id, roll_number, first_name, last_name, is_flagged, parent_contact_unavailable, created_at",
        [
          Number(classroom_id),
          Number(roll_number),
          first_name.trim(),
          last_name.trim(),
          contactUnavailable,
        ],
      );

      let parent = null;
      if (hasParentDetails) {
        const normalizedPhone = normalizePhoneNumber(parent_phone);
        parent = await getOrCreateParentByPhone(client, normalizedPhone);
        await client.query(
          "INSERT INTO school_parents (school_id, parent_id, status, accepted_at) VALUES ($1, $2, 'active', now()) ON CONFLICT (school_id, parent_id) DO UPDATE SET status = 'active', accepted_at = COALESCE(school_parents.accepted_at, now())",
          [req.school_id, parent.parent_id],
        );
        const relationshipValue =
          relationship === "Other"
            ? relationship_description.trim()
            : relationship;
        await client.query(
          "INSERT INTO student_parents (student_id, parent_id, relationship, status, parent_accepted_at, school_confirmed_at) VALUES ($1, $2, $3, 'verified', now(), now())",
          [result.rows[0].student_id, parent.parent_id, relationshipValue],
        );
      }
      await client.query("COMMIT");

      return res.status(201).json({
        student: result.rows[0],
        ...(parent
          ? {
              parent_contact: {
                parent_id: parent.parent_id,
                phone_number: parent.phone_number,
                relationship:
                  relationship === "Other"
                    ? relationship_description.trim()
                    : relationship,
                status: "pending",
              },
            }
          : {}),
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "42703") {
        return res
          .status(503)
          .json({
            message:
              "Student registration is not available until the latest database migration is applied.",
          });
      }
      // Handle duplicate roll number in classroom
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Roll number already exists in this classroom",
        });
      }

      return next(error);
    } finally {
      client.release();
    }
  },
);

app.get("/students", requireSchoolAuth, async (req, res, next) => {
  try {
    // Fetch school students
    const result = await pool.query(
      "SELECT s.student_id, s.classroom_id, s.roll_number, s.first_name, s.last_name, s.is_flagged, s.parent_contact_unavailable, s.created_at FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE c.school_id = $1 ORDER BY s.created_at DESC",
      [req.school_id],
    );

    return res.status(200).json({
      students: result.rows,
    });
  } catch (error) {
    return next(error);
  }
});

app.get("/students/:student_id", requireSchoolAuth, async (req, res, next) => {
  if (!requirePositiveIntegerParam(req, res, "student_id")) return;
  try {
    // Fetch school student
    const result = await pool.query(
      "SELECT s.student_id, s.classroom_id, s.roll_number, s.first_name, s.last_name, s.is_flagged, s.parent_contact_unavailable, s.created_at FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2",
      [req.params.student_id, req.school_id],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "Student not found",
      });
    }

    return res.status(200).json({
      student: result.rows[0],
    });
  } catch (error) {
    return next(error);
  }
});

app.patch(
  "/students/:student_id",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    const updates = [];
    const values = [];

    if (Object.prototype.hasOwnProperty.call(req.body, "classroom_id")) {
      if (
        !Number.isInteger(Number(req.body.classroom_id)) ||
        Number(req.body.classroom_id) <= 0
      ) {
        return res
          .status(400)
          .json({ message: "classroom_id must be a positive integer" });
      }
      const classroomResult = await pool.query(
        "SELECT classroom_id FROM classrooms WHERE classroom_id = $1 AND school_id = $2",
        [Number(req.body.classroom_id), req.school_id],
      );
      if (classroomResult.rows.length === 0)
        return res.status(404).json({ message: "Classroom not found" });
      values.push(Number(req.body.classroom_id));
      updates.push(`classroom_id = $${values.length}`);
    }

    // Validate update fields
    if (Object.prototype.hasOwnProperty.call(req.body, "roll_number")) {
      const { roll_number } = req.body;

      if (!Number.isInteger(Number(roll_number)) || Number(roll_number) <= 0) {
        return res.status(400).json({
          message: "roll_number must be a positive integer",
        });
      }

      values.push(Number(roll_number));
      updates.push(`roll_number = $${values.length}`);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "first_name")) {
      const { first_name } = req.body;

      if (typeof first_name !== "string" || first_name.trim() === "") {
        return res.status(400).json({
          message: "first_name must be a non-empty string",
        });
      }

      if (!requireMaxStringLength(res, "first_name", first_name, 50)) return;

      values.push(first_name.trim());
      updates.push(`first_name = $${values.length}`);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "last_name")) {
      const { last_name } = req.body;

      if (typeof last_name !== "string" || last_name.trim() === "") {
        return res.status(400).json({
          message: "last_name must be a non-empty string",
        });
      }

      if (!requireMaxStringLength(res, "last_name", last_name, 50)) return;

      values.push(last_name.trim());
      updates.push(`last_name = $${values.length}`);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "is_flagged")) {
      const { is_flagged } = req.body;

      if (typeof is_flagged !== "boolean") {
        return res.status(400).json({
          message: "is_flagged must be a boolean",
        });
      }

      values.push(is_flagged);
      updates.push(`is_flagged = $${values.length}`);
    }

    if (updates.length === 0) {
      return res.status(400).json({
        message: "At least one valid field is required",
      });
    }

    try {
      // Update school student
      values.push(req.params.student_id, req.school_id);
      const result = await pool.query(
        `UPDATE students s SET ${updates.join(
          ", ",
        )} FROM classrooms c WHERE s.classroom_id = c.classroom_id AND s.student_id = $${
          values.length - 1
        } AND c.school_id = $${values.length} RETURNING s.student_id, s.classroom_id, s.roll_number, s.first_name, s.last_name, s.is_flagged, s.created_at`,
        values,
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      return res.status(200).json({
        student: result.rows[0],
      });
    } catch (error) {
      // Handle duplicate roll number in classroom
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Roll number already exists in this classroom",
        });
      }

      return next(error);
    }
  },
);

app.delete(
  "/students/:student_id",
  requireSchoolAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      // Delete school student
      const result = await pool.query(
        "DELETE FROM students s USING classrooms c WHERE s.classroom_id = c.classroom_id AND s.student_id = $1 AND c.school_id = $2 RETURNING s.student_id",
        [req.params.student_id, req.school_id],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      return res.status(200).json({
        message: "Student deleted successfully",
      });
    } catch (error) {
      if (error.code === "23503") {
        return res.status(409).json({
          message: "Cannot delete student with related records",
        });
      }

      return next(error);
    }
  },
);

function hashParentOtp(phoneNumber, otp) {
  return crypto
    .createHash("sha256")
    .update(`${phoneNumber}:${otp}:${process.env.JWT_SECRET}`)
    .digest("hex");
}

function isParentOtpMatch(expectedHash, phoneNumber, otp) {
  const actualHash = hashParentOtp(phoneNumber, otp);
  return crypto.timingSafeEqual(
    Buffer.from(expectedHash, "hex"),
    Buffer.from(actualHash, "hex"),
  );
}

app.post(
  "/parents/login/request-otp",
  otpRequestLimiter,
  requireJsonBody,
  async (req, res, next) => {
    const { phone_number } = req.body;

    // Validate phone number
    if (typeof phone_number !== "string" || phone_number.trim() === "") {
      return res.status(400).json({
        message: "phone_number is required",
      });
    }

    const phoneNumber = normalizePhoneNumber(phone_number);
    if (!isValidPhoneNumber(phone_number)) {
      return res
        .status(400)
        .json({ message: phoneValidationMessage(phone_number) });
    }

    let demoOtpConfig;
    try {
      demoOtpConfig = getDemoParentOtpConfig();
    } catch (error) {
      return next(error);
    }

    const isDemoParentPhone =
      demoOtpConfig.enabled && demoOtpConfig.phoneNumbers.has(phoneNumber);

    if (!isDemoParentPhone && !isOtpSmsDeliveryConfigured()) {
      return res.status(503).json({
        message: "OTP delivery is not configured",
      });
    }

    const cooldownState = getOtpCooldownState(phoneNumber);

    if (!cooldownState.allowed) {
      return res.status(429).json({
        message: "OTP was requested recently. Please try again later.",
        retry_after_seconds: cooldownState.retryAfterSeconds,
      });
    }

    recordOtpRequestCooldown(phoneNumber);

    try {
      // Find active parent
      const result = await pool.query(
        `SELECT parent_id FROM parents WHERE ${CANONICAL_PARENT_PHONE_SQL} = $1 AND status = 'active'`,
        [phoneNumber],
      );

      if (result.rows.length === 0) {
        return res.status(200).json(createOtpRequestSuccessResponse());
      }

      const otp = isDemoParentPhone
        ? demoOtpConfig.otp
        : String(crypto.randomInt(100000, 1000000));
      parentOtpStore.set(phoneNumber, {
        parent_id: result.rows[0].parent_id,
        otp_hash: hashParentOtp(phoneNumber, otp),
        expires_at: Date.now() + 5 * 60 * 1000,
        attempts_remaining: 5,
      });

      if (
        !isDemoParentPhone &&
        (isMockOtpSmsProviderEnabled() ||
          (getOtpSmsProvider() === "twilio" && !canReturnDevelopmentOtp()))
      ) {
        await sendOtpSms(phoneNumber, otp);
      }

      return res
        .status(200)
        .json(createOtpRequestSuccessResponse(isDemoParentPhone ? undefined : otp));
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/parents/login/verify-otp",
  otpVerifyLimiter,
  requireJsonBody,
  async (req, res, next) => {
    const { phone_number, otp } = req.body;

    // Validate OTP input
    if (
      typeof phone_number !== "string" ||
      phone_number.trim() === "" ||
      typeof otp !== "string" ||
      !/^\d{6}$/.test(otp)
    ) {
      return res.status(400).json({
        message: "phone_number and a valid OTP are required",
      });
    }

    const phoneNumber = normalizePhoneNumber(phone_number);
    if (!isValidPhoneNumber(phone_number)) {
      return res
        .status(400)
        .json({ message: phoneValidationMessage(phone_number) });
    }
    const otpState = parentOtpStore.get(phoneNumber);

    if (!otpState) {
      return res.status(401).json({
        message: "Invalid or expired OTP",
      });
    }

    if (Date.now() > otpState.expires_at) {
      parentOtpStore.delete(phoneNumber);
      return res.status(401).json({
        message: "Invalid or expired OTP",
      });
    }

    if (otpState.attempts_remaining <= 0) {
      parentOtpStore.delete(phoneNumber);
      return res.status(401).json({
        message: "Invalid or expired OTP",
      });
    }

    if (!isParentOtpMatch(otpState.otp_hash, phoneNumber, otp)) {
      otpState.attempts_remaining -= 1;

      if (otpState.attempts_remaining <= 0) {
        parentOtpStore.delete(phoneNumber);
      } else {
        parentOtpStore.set(phoneNumber, otpState);
      }

      return res.status(401).json({
        message: "Invalid or expired OTP",
      });
    }

    try {
      // Verify active parent
      const result = await pool.query(
        `UPDATE parents SET phone_verified_at = COALESCE(phone_verified_at, now()) WHERE parent_id = $1 AND ${CANONICAL_PARENT_PHONE_SQL} = $2 AND status = 'active' RETURNING parent_id`,
        [otpState.parent_id, phoneNumber],
      );

      if (result.rows.length === 0) {
        parentOtpStore.delete(phoneNumber);
        return res.status(401).json({
          message: "Invalid or expired OTP",
        });
      }

      // Issue parent token
      parentOtpStore.delete(phoneNumber);
      const token = jwt.sign(
        {
          parent_id: result.rows[0].parent_id,
          role: "parent",
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" },
      );

      return res.status(200).json({
        message: "Login successful",
        token,
        parent_id: result.rows[0].parent_id,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.get("/parents/me/students", requireParentAuth, async (req, res, next) => {
  try {
    // Fetch verified students linked to the authenticated parent
    const result = await pool.query(
      "SELECT s.student_id, s.first_name, s.last_name, s.roll_number, s.classroom_id, c.class_name, sc.school_name FROM student_parents sp INNER JOIN parents p ON p.parent_id = sp.parent_id INNER JOIN students s ON sp.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id INNER JOIN schools sc ON c.school_id = sc.school_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.parent_id = $1 AND sp.status = 'verified' AND p.phone_verified_at IS NOT NULL ORDER BY sc.school_name ASC, c.class_name ASC, s.roll_number ASC",
      [Number(req.parent_id)],
    );

    return res.status(200).json({
      students: result.rows,
    });
  } catch (error) {
    return next(error);
  }
});

app.get(
  "/parents/me/pending-student-links",
  requireParentAuth,
  async (req, res, next) => {
    try {
      const result = await pool.query(
        "SELECT sp.student_id, sp.parent_id, sp.relationship, sp.status, sp.parent_accepted_at, sp.school_confirmed_at, s.first_name, s.last_name, s.roll_number, c.class_name, c.school_id, sc.school_name FROM student_parents sp INNER JOIN students s ON s.student_id = sp.student_id INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN schools sc ON sc.school_id = c.school_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.parent_id = $1 AND sp.status = 'pending' ORDER BY sc.school_name ASC, c.class_name ASC, s.roll_number ASC",
        [Number(req.parent_id)],
      );
      return res.status(200).json({ student_links: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/parents/me/students/:student_id/hb-tests",
  requireParentAuth,
  async (req, res, next) => {
    // Validate student ID
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      // Verify verified parent-student link
      const linkResult = await pool.query(
        "SELECT sp.student_id FROM student_parents sp INNER JOIN parents p ON p.parent_id = sp.parent_id INNER JOIN students s ON s.student_id = sp.student_id INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.student_id = $1 AND sp.parent_id = $2 AND sp.status = 'verified' AND p.phone_verified_at IS NOT NULL",
        [Number(req.params.student_id), Number(req.parent_id)],
      );

      if (linkResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Fetch verified linked student Hb tests
      const result = await pool.query(
        "SELECT test_id, student_id, test_date, hb_level, recorded_by, created_at FROM hb_tests WHERE student_id = $1 ORDER BY test_date DESC, created_at DESC",
        [Number(req.params.student_id)],
      );

      return res.status(200).json({
        hb_tests: result.rows,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/parents/me/students/:student_id/tablet-courses",
  requireParentAuth,
  async (req, res, next) => {
    // Validate student ID
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      // Verify verified parent-student link
      const linkResult = await pool.query(
        "SELECT sp.student_id FROM student_parents sp INNER JOIN parents p ON p.parent_id = sp.parent_id INNER JOIN students s ON s.student_id = sp.student_id INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.student_id = $1 AND sp.parent_id = $2 AND sp.status = 'verified' AND p.phone_verified_at IS NOT NULL",
        [Number(req.params.student_id), Number(req.parent_id)],
      );

      if (linkResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Fetch verified linked student tablet courses
      const result = await pool.query(
        "SELECT course_id, student_id, test_id, start_date, end_date, created_at FROM tablet_courses WHERE student_id = $1 ORDER BY start_date DESC, created_at DESC",
        [Number(req.params.student_id)],
      );

      return res.status(200).json({
        tablet_courses: result.rows,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/school/parents/invitations",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const phoneNumber =
      typeof req.body.phone_number === "string"
        ? normalizePhoneNumber(req.body.phone_number)
        : "";
    if (!phoneNumber)
      return res.status(400).json({ message: "Phone number is required." });
    if (!isValidPhoneNumber(phoneNumber))
      return res
        .status(400)
        .json({ message: phoneValidationMessage(phoneNumber) });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const parent = await getOrCreateParentByPhone(client, phoneNumber);
      const association = await client.query(
        "INSERT INTO school_parents (school_id, parent_id, status) VALUES ($1, $2, 'pending') ON CONFLICT (school_id, parent_id) DO UPDATE SET status = CASE WHEN school_parents.status = 'revoked' THEN 'pending' ELSE school_parents.status END, invited_at = CASE WHEN school_parents.status = 'revoked' THEN now() ELSE school_parents.invited_at END RETURNING school_id, parent_id, status, invited_at, accepted_at, revoked_at",
        [req.school_id, parent.parent_id],
      );
      await client.query("COMMIT");
      return res
        .status(201)
        .json({ invitation: association.rows[0], parent });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  },
);

app.get("/school/parents", requireSchoolAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT p.parent_id, p.phone_number, p.phone_verified_at, p.status AS parent_status, p.created_at, sp.status AS association_status, sp.invited_at, sp.accepted_at, sp.revoked_at FROM school_parents sp INNER JOIN parents p ON p.parent_id = sp.parent_id WHERE sp.school_id = $1 ORDER BY sp.invited_at DESC",
      [req.school_id],
    );
    return res.status(200).json({ parents: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.patch(
  "/school/parents/:parent_id/revoke",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "parent_id")) return;
    try {
      const result = await pool.query(
        "UPDATE school_parents SET status = 'revoked', revoked_at = now() WHERE school_id = $1 AND parent_id = $2 RETURNING school_id, parent_id, status, invited_at, accepted_at, revoked_at",
        [req.school_id, req.params.parent_id],
      );
      if (result.rows.length === 0)
        return res
          .status(404)
          .json({ message: "School-parent association not found" });
      return res.status(200).json({ association: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/parents/me/school-invitations",
  requireParentAuth,
  async (req, res, next) => {
    try {
      const result = await pool.query(
        "SELECT sp.school_id, s.school_name, sp.status, sp.invited_at, sp.accepted_at FROM school_parents sp INNER JOIN schools s ON s.school_id = sp.school_id WHERE sp.parent_id = $1 AND sp.status = 'pending' ORDER BY sp.invited_at DESC",
        [req.parent_id],
      );
      return res.status(200).json({ invitations: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.patch(
  "/parents/me/school-invitations/:school_id",
  requireParentAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "school_id")) return;
    if (req.body.status !== "active" && req.body.status !== "declined")
      return res
        .status(400)
        .json({ message: "status must be active or declined" });
    try {
      const result = await pool.query(
        "UPDATE school_parents SET status = $1, accepted_at = CASE WHEN $1 = 'active' THEN now() ELSE accepted_at END WHERE school_id = $2 AND parent_id = $3 AND status = 'pending' RETURNING school_id, parent_id, status, invited_at, accepted_at, revoked_at",
        [req.body.status, req.params.school_id, req.parent_id],
      );
      if (result.rows.length === 0)
        return res.status(404).json({ message: "Invitation not found" });
      return res.status(200).json({ association: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/parents",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { phone_number } = req.body;

    // Validate required fields
    if (typeof phone_number !== "string" || phone_number.trim() === "") {
      return res.status(400).json({
        message: "phone_number is required",
      });
    }

    if (!requireMaxStringLength(res, "phone_number", phone_number, 20)) return;

    const phoneNumber = normalizePhoneNumber(phone_number);
    if (!isValidPhoneNumber(phone_number)) {
      return res
        .status(400)
        .json({ message: phoneValidationMessage(phone_number) });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockParentPhone(client, phoneNumber);
      const existing = await findParentByCanonicalPhone(client, phoneNumber, true);
      if (existing.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({ message: "Phone number already exists" });
      }

      const result = await client.query(
        `INSERT INTO parents (phone_number) VALUES ($1) RETURNING ${PARENT_COLUMNS}`,
        [phoneNumber],
      );
      await client.query("COMMIT");

      return res.status(201).json({
        parent: result.rows[0],
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      // Handle duplicate phone number
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Phone number already exists",
        });
      }

      return next(error);
    } finally {
      client.release();
    }
  },
);

app.get("/parents", requireSchoolAuth, async (req, res, next) => {
  try {
    // Fetch school-linked parents
    const result = await pool.query(
      "SELECT p.parent_id, p.phone_number, p.phone_verified_at, p.status, p.created_at, sp.status AS association_status, sp.invited_at, sp.accepted_at, sp.revoked_at FROM parents p INNER JOIN school_parents sp ON p.parent_id = sp.parent_id WHERE sp.school_id = $1 ORDER BY sp.invited_at DESC",
      [req.school_id],
    );

    return res.status(200).json({
      parents: result.rows,
    });
  } catch (error) {
    return next(error);
  }
});

app.post(
  "/students/:student_id/parents",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    const { parent_id, relationship } = req.body;

    // Validate required fields
    if (!Number.isInteger(Number(parent_id)) || Number(parent_id) <= 0) {
      return res.status(400).json({
        message: "parent_id is required",
      });
    }

    if (
      relationship !== undefined &&
      relationship !== null &&
      (typeof relationship !== "string" || relationship.trim() === "")
    ) {
      return res.status(400).json({
        message: "relationship must be a non-empty string",
      });
    }

    if (
      relationship !== undefined &&
      relationship !== null &&
      !requireMaxStringLength(res, "relationship", relationship, 30)
    ) {
      return;
    }

    try {
      // Verify student ownership
      const studentResult = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2",
        [req.params.student_id, req.school_id],
      );

      if (studentResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Link only parents with an active school association.
      const result = await pool.query(
        "INSERT INTO student_parents (student_id, parent_id, relationship, status) SELECT $1, p.parent_id, $3, 'pending' FROM parents p INNER JOIN school_parents shp ON shp.parent_id = p.parent_id AND shp.school_id = $4 AND shp.status = 'active' WHERE p.parent_id = $2 RETURNING student_id, parent_id, relationship, status, created_at",
        [
          req.params.student_id,
          Number(parent_id),
          relationship === undefined || relationship === null
            ? null
            : relationship.trim(),
          req.school_id,
        ],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Student or parent not found",
        });
      }

      return res.status(201).json({
        student_parent: result.rows[0],
      });
    } catch (error) {
      // Handle duplicate student-parent link
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Parent is already linked to this student",
        });
      }

      return next(error);
    }
  },
);

app.get(
  "/students/:student_id/parents",
  requireSchoolAuth,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    try {
      // Verify student ownership
      const studentResult = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2",
        [req.params.student_id, req.school_id],
      );

      if (studentResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Fetch linked parents
      const result = await pool.query(
        "SELECT p.parent_id, p.phone_number, p.phone_verified_at, p.status, p.created_at, sp.relationship, sp.status AS link_status, sp.parent_accepted_at, sp.school_confirmed_at, shp.status AS association_status, sp.created_at AS linked_at FROM parents p INNER JOIN student_parents sp ON p.parent_id = sp.parent_id INNER JOIN students s ON s.student_id = sp.student_id INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN school_parents shp ON shp.parent_id = p.parent_id AND shp.school_id = c.school_id WHERE sp.student_id = $1 ORDER BY sp.created_at DESC",
        [req.params.student_id],
      );

      return res.status(200).json({
        parents: result.rows,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.patch(
  "/parents/me/students/:student_id/accept",
  requireParentAuth,
  requireJsonBody,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    if (req.body.accepted !== true && req.body.accepted !== false)
      return res.status(400).json({ message: "accepted must be a boolean" });
    try {
      const result = await pool.query(
        "UPDATE student_parents sp SET parent_accepted_at = CASE WHEN $1 THEN now() ELSE NULL END, status = CASE WHEN $1 AND school_confirmed_at IS NOT NULL THEN 'verified' WHEN $1 THEN 'pending' ELSE 'pending' END FROM students s INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.student_id = $2 AND sp.parent_id = $3 AND sp.status = 'pending' RETURNING sp.student_id, sp.parent_id, sp.relationship, sp.status, sp.created_at",
        [req.body.accepted, req.params.student_id, req.parent_id],
      );
      if (result.rows.length === 0)
        return res.status(404).json({ message: "Student link not found" });
      return res.status(200).json({ student_parent: result.rows[0] });
    } catch (error) {
      return next(error);
    }
  },
);

app.patch(
  "/students/:student_id/parents/:parent_id",
  requireSchoolAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { status } = req.body;

    // Validate link identifiers
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;
    if (!requirePositiveIntegerParam(req, res, "parent_id")) return;

    if (status !== "verified" && status !== "pending") {
      return res.status(400).json({
        message: "status must be either verified or pending",
      });
    }

    try {
      // School confirmation is allowed only after parent acceptance.
      if (status === "verified") {
        const accepted = await pool.query(
          "SELECT sp.parent_accepted_at FROM student_parents sp INNER JOIN students s ON s.student_id = sp.student_id INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.student_id = $1 AND sp.parent_id = $2 AND c.school_id = $3",
          [
            Number(req.params.student_id),
            Number(req.params.parent_id),
            req.school_id,
          ],
        );
        if (accepted.rows.length === 0)
          return res
            .status(404)
            .json({ message: "Student-parent link not found" });
        if (!accepted.rows[0].parent_accepted_at)
          return res
            .status(409)
            .json({ message: "Parent must accept the student link first" });
      }
      // Update only links for students owned by this school
      const result = await pool.query(
        "UPDATE student_parents sp SET status = $1, school_confirmed_at = CASE WHEN $1 = 'verified' THEN now() ELSE NULL END FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.student_id = s.student_id AND sp.student_id = $2 AND sp.parent_id = $3 AND c.school_id = $4 RETURNING sp.student_id, sp.parent_id, sp.relationship, sp.status, sp.created_at",
        [
          status,
          Number(req.params.student_id),
          Number(req.params.parent_id),
          req.school_id,
        ],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Student-parent link not found",
        });
      }

      return res.status(200).json({
        student_parent: result.rows[0],
      });
    } catch (error) {
      // Handle database constraint errors
      if (error.code === "23503" || error.code === "23514") {
        return res.status(400).json({
          message: "Invalid student-parent link data",
        });
      }

      return next(error);
    }
  },
);

app.post(
  "/students/:student_id/hb-tests",
  requireTeacherAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { hb_level, test_date } = req.body;

    // Validate test input
    const hbLevel = Number(hb_level);
    const parsedTestDate = new Date(test_date);

    if (!requirePositiveIntegerParam(req, res, "student_id")) return;

    if (
      test_date === undefined ||
      Number.isNaN(parsedTestDate.getTime()) ||
      parsedTestDate.toISOString().slice(0, 10) !== test_date
    ) {
      return res.status(400).json({
        message: "test_date must be a valid date in YYYY-MM-DD format",
      });
    }

    if (Number.isNaN(hbLevel) || hbLevel < 2.0 || hbLevel > 25.0) {
      return res.status(400).json({
        message: "hb_level must be between 2.0 and 25.0",
      });
    }

    try {
      // Verify the student belongs to the authenticated teacher's classroom.
      const studentResult = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3",
        [Number(req.params.student_id), req.school_id, Number(req.teacher_id)],
      );

      if (studentResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found or not assigned to you",
        });
      }

      // Record Hb test
      const result = await pool.query(
        "INSERT INTO hb_tests (student_id, test_date, hb_level, recorded_by) VALUES ($1, $2, $3, $4) RETURNING test_id, student_id, test_date, hb_level, recorded_by, created_at",
        [
          Number(req.params.student_id),
          test_date,
          hbLevel,
          Number(req.teacher_id),
        ],
      );

      return res.status(201).json({
        hb_test: result.rows[0],
      });
    } catch (error) {
      // Handle database constraint errors
      if (error.code === "23505") {
        return res.status(409).json({
          message: "Hb test already exists",
        });
      }

      if (error.code === "23503" || error.code === "23514") {
        return res.status(400).json({
          message: "Invalid Hb test data",
        });
      }

      return next(error);
    }
  },
);

app.get(
  "/students/:student_id/hb-tests",
  requireSchoolAuth,
  async (req, res, next) => {
    // Validate student ID
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;

    try {
      // Verify student ownership
      const studentResult = await pool.query(
        "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2",
        [Number(req.params.student_id), req.school_id],
      );

      if (studentResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Fetch student Hb tests
      const result = await pool.query(
        "SELECT test_id, student_id, test_date, hb_level, recorded_by, created_at FROM hb_tests WHERE student_id = $1 ORDER BY test_date DESC, created_at DESC",
        [Number(req.params.student_id)],
      );

      return res.status(200).json({
        hb_tests: result.rows,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.get("/hb-tests/:test_id", requireSchoolAuth, async (req, res, next) => {
  // Validate test ID
  if (!requirePositiveIntegerParam(req, res, "test_id")) return;

  try {
    // Fetch school Hb test
    const result = await pool.query(
      "SELECT h.test_id, h.student_id, h.test_date, h.hb_level, h.recorded_by, h.created_at FROM hb_tests h INNER JOIN students s ON h.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE h.test_id = $1 AND c.school_id = $2",
      [Number(req.params.test_id), req.school_id],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        message: "Hb test not found",
      });
    }

    return res.status(200).json({
      hb_test: result.rows[0],
    });
  } catch (error) {
    return next(error);
  }
});

app.post(
  "/students/:student_id/tablet-courses",
  requireTeacherAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { test_id, start_date, end_date } = req.body;

    // Validate course input
    const parsedStartDate = new Date(start_date);
    const parsedEndDate = new Date(end_date);

    if (
      !Number.isInteger(Number(req.teacher_id)) ||
      Number(req.teacher_id) <= 0
    ) {
      return res.status(401).json({
        message: "Authenticated teacher is required to create tablet courses",
      });
    }

    if (!requirePositiveIntegerParam(req, res, "student_id")) return;

    if (!Number.isInteger(Number(test_id)) || Number(test_id) <= 0) {
      return res.status(400).json({
        message: "test_id must be a valid Hb test ID",
      });
    }

    if (
      start_date === undefined ||
      Number.isNaN(parsedStartDate.getTime()) ||
      parsedStartDate.toISOString().slice(0, 10) !== start_date
    ) {
      return res.status(400).json({
        message: "start_date must be a valid date in YYYY-MM-DD format",
      });
    }

    if (
      end_date === undefined ||
      Number.isNaN(parsedEndDate.getTime()) ||
      parsedEndDate.toISOString().slice(0, 10) !== end_date
    ) {
      return res.status(400).json({
        message: "end_date must be a valid date in YYYY-MM-DD format",
      });
    }

    if (parsedEndDate < parsedStartDate) {
      return res.status(400).json({
        message: "end_date must be on or after start_date",
      });
    }

    try {
      // Verify teacher ownership
      const teacherResult = await pool.query(
        "SELECT teacher_id FROM teachers WHERE teacher_id = $1 AND school_id = $2",
        [Number(req.teacher_id), req.school_id],
      );

      if (teacherResult.rows.length === 0) {
        return res.status(400).json({
          message: "Authenticated teacher must belong to this school",
        });
      }

      // Verify student ownership
      const studentQuery =
        req.auth_role === "teacher"
          ? "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3"
          : "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2";
      const studentParams =
        req.auth_role === "teacher"
          ? [
              Number(req.params.student_id),
              req.school_id,
              Number(req.teacher_id),
            ]
          : [Number(req.params.student_id), req.school_id];
      const studentResult = await pool.query(studentQuery, studentParams);

      if (studentResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Verify Hb test ownership
      const testResult = await pool.query(
        "SELECT h.test_id FROM hb_tests h INNER JOIN students s ON h.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE h.test_id = $1 AND h.student_id = $2 AND c.school_id = $3",
        [Number(test_id), Number(req.params.student_id), req.school_id],
      );

      if (testResult.rows.length === 0) {
        return res.status(400).json({
          message: "test_id must belong to this student",
        });
      }

      // Prevent duplicate tablet courses for the same student and Hb test
      const existingCourseResult = await pool.query(
        "SELECT course_id FROM tablet_courses WHERE student_id = $1 AND test_id = $2",
        [Number(req.params.student_id), Number(test_id)],
      );

      if (existingCourseResult.rows.length > 0) {
        return res.status(409).json({
          message: "Tablet course already exists for this student and Hb test",
        });
      }

      // Create tablet course
      const result = await pool.query(
        "INSERT INTO tablet_courses (student_id, test_id, start_date, end_date) VALUES ($1, $2, $3, $4) RETURNING course_id, student_id, test_id, start_date, end_date, created_at",
        [Number(req.params.student_id), Number(test_id), start_date, end_date],
      );

      return res.status(201).json({
        tablet_course: result.rows[0],
      });
    } catch (error) {
      // Handle database constraint errors
      if (
        error.code === "23505" &&
        error.constraint === "tablet_courses_student_id_test_id_key"
      ) {
        return res.status(409).json({
          message: "Tablet course already exists for this student and Hb test",
        });
      }

      if (error.code === "23503" || error.code === "23514") {
        return res.status(400).json({
          message: "Invalid tablet course data",
        });
      }

      return next(error);
    }
  },
);

app.get(
  "/students/:student_id/tablet-courses",
  authMiddleware,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;

    if (req.auth_role !== "teacher" && req.auth_role !== "school") {
      return res.status(401).json({
        message: "Teacher or school authentication required",
      });
    }

    try {
      if (req.auth_role === "school") {
        if (
          !Number.isInteger(Number(req.school_id)) ||
          Number(req.school_id) <= 0
        ) {
          return res
            .status(401)
            .json({ message: "School authentication required" });
        }
        const schoolCheck = await pool.query(
          "SELECT session_version FROM schools WHERE school_id = $1",
          [req.school_id],
        );
        if (
          schoolCheck.rows.length === 0 ||
          Number(schoolCheck.rows[0].session_version) !==
            Number(req.session_version || 0)
        ) {
          return res.status(401).json({ message: "Invalid or expired token" });
        }
      } else {
        if (
          !Number.isInteger(Number(req.teacher_id)) ||
          Number(req.teacher_id) <= 0
        ) {
          return res.status(401).json({
            message: "Authenticated teacher is required to view tablet courses",
          });
        }

        const teacherResult = await pool.query(
          "SELECT teacher_id, is_active FROM teachers WHERE teacher_id = $1 AND school_id = $2",
          [Number(req.teacher_id), req.school_id],
        );

        if (teacherResult.rows.length === 0) {
          return res.status(400).json({
            message: "Authenticated teacher must belong to this school",
          });
        }

        if (!teacherResult.rows[0].is_active) {
          return res
            .status(401)
            .json({ message: "Teacher account is inactive" });
        }
      }

      // Verify student ownership
      const studentQuery =
        req.auth_role === "teacher"
          ? "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2 AND c.teacher_id = $3"
          : "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2";
      const studentParams =
        req.auth_role === "teacher"
          ? [
              Number(req.params.student_id),
              req.school_id,
              Number(req.teacher_id),
            ]
          : [Number(req.params.student_id), req.school_id];
      const studentResult = await pool.query(studentQuery, studentParams);

      if (studentResult.rows.length === 0) {
        return res.status(404).json({
          message: "Student not found",
        });
      }

      // Fetch tablet courses
      const result = await pool.query(
        "SELECT course_id, student_id, test_id, start_date, end_date, created_at FROM tablet_courses WHERE student_id = $1 ORDER BY start_date DESC, created_at DESC",
        [Number(req.params.student_id)],
      );

      return res.status(200).json({
        tablet_courses: result.rows,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/tablet-courses/:course_id",
  authMiddleware,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "course_id")) return;

    if (req.auth_role !== "teacher" && req.auth_role !== "school") {
      return res.status(401).json({
        message: "Teacher or school authentication required",
      });
    }

    try {
      if (req.auth_role === "school") {
        if (
          !Number.isInteger(Number(req.school_id)) ||
          Number(req.school_id) <= 0
        ) {
          return res
            .status(401)
            .json({ message: "School authentication required" });
        }
        const schoolCheck = await pool.query(
          "SELECT session_version FROM schools WHERE school_id = $1",
          [req.school_id],
        );
        if (
          schoolCheck.rows.length === 0 ||
          Number(schoolCheck.rows[0].session_version) !==
            Number(req.session_version || 0)
        ) {
          return res.status(401).json({ message: "Invalid or expired token" });
        }
      } else {
        if (
          !Number.isInteger(Number(req.teacher_id)) ||
          Number(req.teacher_id) <= 0
        ) {
          return res.status(401).json({
            message: "Authenticated teacher is required to view tablet courses",
          });
        }

        const teacherResult = await pool.query(
          "SELECT teacher_id, is_active FROM teachers WHERE teacher_id = $1 AND school_id = $2",
          [Number(req.teacher_id), req.school_id],
        );

        if (teacherResult.rows.length === 0) {
          return res.status(400).json({
            message: "Authenticated teacher must belong to this school",
          });
        }

        if (!teacherResult.rows[0].is_active) {
          return res
            .status(401)
            .json({ message: "Teacher account is inactive" });
        }
      }

      // Fetch school tablet course
      const result = await pool.query(
        "SELECT tc.course_id, tc.student_id, tc.test_id, tc.start_date, tc.end_date, tc.created_at FROM tablet_courses tc INNER JOIN students s ON tc.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE tc.course_id = $1 AND c.school_id = $2",
        [Number(req.params.course_id), req.school_id],
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: "Tablet course not found",
        });
      }

      return res.status(200).json({
        tablet_course: result.rows[0],
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.post(
  "/tablet-courses/:course_id/tablet-doses",
  requireTeacherAuth,
  requireJsonBody,
  async (req, res, next) => {
    const { scheduled_dates } = req.body;

    // Validate course ID
    if (
      !Number.isInteger(Number(req.teacher_id)) ||
      Number(req.teacher_id) <= 0
    ) {
      return res.status(401).json({
        message: "Authenticated teacher is required to create tablet doses",
      });
    }

    if (!requirePositiveIntegerParam(req, res, "course_id")) return;

    if (!Array.isArray(scheduled_dates) || scheduled_dates.length === 0) {
      return res.status(400).json({
        message: "scheduled_dates must be a non-empty array of dates",
      });
    }

    const seenDates = new Set();
    for (const scheduledDate of scheduled_dates) {
      if (typeof scheduledDate !== "string") {
        return res.status(400).json({
          message:
            "scheduled_dates must contain valid dates in YYYY-MM-DD format",
        });
      }

      const parsedDate = new Date(scheduledDate);
      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== scheduledDate
      ) {
        return res.status(400).json({
          message:
            "scheduled_dates must contain valid dates in YYYY-MM-DD format",
        });
      }

      if (seenDates.has(scheduledDate)) {
        return res.status(400).json({
          message: "scheduled_dates must not contain duplicate dates",
        });
      }

      seenDates.add(scheduledDate);
    }

    let client;
    let transactionOpen = false;

    async function rollbackTransaction() {
      if (transactionOpen) {
        transactionOpen = false;
        await client.query("ROLLBACK");
      }
    }

    try {
      client = await pool.connect();
      await client.query("BEGIN");
      transactionOpen = true;

      // Verify teacher ownership
      const teacherResult = await client.query(
        "SELECT teacher_id FROM teachers WHERE teacher_id = $1 AND school_id = $2",
        [Number(req.teacher_id), req.school_id],
      );

      if (teacherResult.rows.length === 0) {
        await rollbackTransaction();
        return res.status(400).json({
          message: "Authenticated teacher must belong to this school",
        });
      }

      // Fetch school tablet course and verify classroom assignment
      const courseResult = await client.query(
        "SELECT tc.course_id, tc.start_date::text AS start_date, tc.end_date::text AS end_date FROM tablet_courses tc INNER JOIN students s ON tc.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE tc.course_id = $1 AND c.school_id = $2 AND c.teacher_id = $3",
        [Number(req.params.course_id), req.school_id, Number(req.teacher_id)],
      );

      if (courseResult.rows.length === 0) {
        await rollbackTransaction();
        return res.status(404).json({
          message: "Tablet course not found",
        });
      }

      const course = courseResult.rows[0];

      if (
        scheduled_dates.some(
          (scheduledDate) =>
            scheduledDate < course.start_date ||
            scheduledDate > course.end_date,
        )
      ) {
        await rollbackTransaction();
        return res.status(400).json({
          message: "scheduled_dates must fall within the tablet course dates",
        });
      }

      const values = [Number(req.params.course_id)];
      const placeholders = scheduled_dates.map((scheduledDate, index) => {
        values.push(scheduledDate);
        return `($1, $${index + 2})`;
      });

      const result = await client.query(
        `INSERT INTO tablet_doses (course_id, scheduled_date) VALUES ${placeholders.join(
          ", ",
        )} RETURNING dose_id, course_id, scheduled_date, status, taken_at, reported_by`,
        values,
      );

      await client.query("COMMIT");
      transactionOpen = false;

      return res.status(201).json({
        tablet_doses: result.rows,
      });
    } catch (error) {
      try {
        await rollbackTransaction();
      } catch (rollbackError) {
        console.error("Transaction rollback failed:", rollbackError.message);
      }

      if (error.code === "23505") {
        return res.status(409).json({
          message: "Tablet dose already exists for one or more scheduled dates",
        });
      }

      if (error.code === "23503" || error.code === "23514") {
        return res.status(400).json({
          message: "Invalid tablet dose data",
        });
      }

      return next(error);
    } finally {
      if (client) {
        client.release();
      }
    }
  },
);

app.get(
  "/tablet-courses/:course_id/tablet-doses",
  authMiddleware,
  async (req, res, next) => {
    if (!requirePositiveIntegerParam(req, res, "course_id")) return;

    if (req.auth_role !== "teacher" && req.auth_role !== "school") {
      return res.status(401).json({
        message: "Teacher or school authentication required",
      });
    }

    try {
      if (req.auth_role === "school") {
        if (
          !Number.isInteger(Number(req.school_id)) ||
          Number(req.school_id) <= 0
        ) {
          return res
            .status(401)
            .json({ message: "School authentication required" });
        }
        const schoolCheck = await pool.query(
          "SELECT session_version FROM schools WHERE school_id = $1",
          [req.school_id],
        );
        if (
          schoolCheck.rows.length === 0 ||
          Number(schoolCheck.rows[0].session_version) !==
            Number(req.session_version || 0)
        ) {
          return res.status(401).json({ message: "Invalid or expired token" });
        }
      } else {
        if (
          !Number.isInteger(Number(req.teacher_id)) ||
          Number(req.teacher_id) <= 0
        ) {
          return res.status(401).json({
            message: "Authenticated teacher is required to view tablet doses",
          });
        }
        const teacherResult = await pool.query(
          "SELECT teacher_id, is_active FROM teachers WHERE teacher_id = $1 AND school_id = $2",
          [Number(req.teacher_id), req.school_id],
        );
        if (teacherResult.rows.length === 0) {
          return res.status(400).json({
            message: "Authenticated teacher must belong to this school",
          });
        }
        if (!teacherResult.rows[0].is_active) {
          return res
            .status(401)
            .json({ message: "Teacher account is inactive" });
        }
      }

      // Verify course belongs to school
      const courseResult = await pool.query(
        "SELECT tc.course_id FROM tablet_courses tc INNER JOIN students s ON tc.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE tc.course_id = $1 AND c.school_id = $2",
        [Number(req.params.course_id), req.school_id],
      );
      if (courseResult.rows.length === 0) {
        return res.status(404).json({ message: "Tablet course not found" });
      }

      const result = await pool.query(
        "SELECT td.dose_id, td.course_id, td.scheduled_date, td.status, td.taken_at, td.reported_by FROM tablet_doses td WHERE td.course_id = $1 ORDER BY td.scheduled_date ASC, td.created_at ASC",
        [Number(req.params.course_id)],
      );
      return res.status(200).json({ tablet_doses: result.rows });
    } catch (error) {
      return next(error);
    }
  },
);

app.get(
  "/students/:student_id/tablet-doses",
  authMiddleware,
  async (req, res, next) => {
    // Validate student ID
    if (!requirePositiveIntegerParam(req, res, "student_id")) return;

    if (
      req.auth_role !== "parent" &&
      req.auth_role !== "teacher" &&
      req.auth_role !== "school"
    ) {
      return res.status(401).json({
        message: "Parent, teacher, or school authentication required",
      });
    }

    try {
      if (req.auth_role === "school") {
        if (
          !Number.isInteger(Number(req.school_id)) ||
          Number(req.school_id) <= 0
        ) {
          return res
            .status(401)
            .json({ message: "School authentication required" });
        }
        const schoolCheck = await pool.query(
          "SELECT session_version FROM schools WHERE school_id = $1",
          [req.school_id],
        );
        if (
          schoolCheck.rows.length === 0 ||
          Number(schoolCheck.rows[0].session_version) !==
            Number(req.session_version || 0)
        ) {
          return res.status(401).json({ message: "Invalid or expired token" });
        }
        const studentResult = await pool.query(
          "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2",
          [Number(req.params.student_id), req.school_id],
        );
        if (studentResult.rows.length === 0) {
          return res.status(404).json({
            message: "Student not found",
          });
        }
      } else if (req.auth_role === "parent") {
        if (
          !Number.isInteger(Number(req.parent_id)) ||
          Number(req.parent_id) <= 0
        ) {
          return res.status(401).json({
            message: "Parent authentication required",
          });
        }

        // Verify verified parent-student link
        const linkResult = await pool.query(
          "SELECT sp.student_id FROM student_parents sp INNER JOIN parents p ON p.parent_id = sp.parent_id INNER JOIN students s ON s.student_id = sp.student_id INNER JOIN classrooms c ON c.classroom_id = s.classroom_id INNER JOIN school_parents shp ON shp.school_id = c.school_id AND shp.parent_id = sp.parent_id AND shp.status = 'active' WHERE sp.student_id = $1 AND sp.parent_id = $2 AND sp.status = 'verified' AND p.phone_verified_at IS NOT NULL",
          [Number(req.params.student_id), Number(req.parent_id)],
        );

        if (linkResult.rows.length === 0) {
          return res.status(404).json({
            message: "Student not found",
          });
        }
      } else {
        if (
          !Number.isInteger(Number(req.teacher_id)) ||
          Number(req.teacher_id) <= 0
        ) {
          return res.status(401).json({
            message: "Teacher authentication required",
          });
        }

        // Verify teacher ownership
        const teacherResult = await pool.query(
          "SELECT teacher_id FROM teachers WHERE teacher_id = $1 AND school_id = $2",
          [Number(req.teacher_id), req.school_id],
        );

        if (teacherResult.rows.length === 0) {
          return res.status(400).json({
            message: "Authenticated teacher must belong to this school",
          });
        }

        // Verify student ownership
        const studentResult = await pool.query(
          "SELECT s.student_id FROM students s INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE s.student_id = $1 AND c.school_id = $2",
          [Number(req.params.student_id), req.school_id],
        );

        if (studentResult.rows.length === 0) {
          return res.status(404).json({
            message: "Student not found",
          });
        }
      }

      // Fetch student tablet doses
      const result = await pool.query(
        "SELECT td.dose_id, td.course_id, td.scheduled_date, td.status, td.taken_at, td.reported_by FROM tablet_doses td INNER JOIN tablet_courses tc ON td.course_id = tc.course_id WHERE tc.student_id = $1 ORDER BY td.scheduled_date ASC, td.created_at ASC",
        [Number(req.params.student_id)],
      );

      return res.status(200).json({
        tablet_doses: result.rows,
      });
    } catch (error) {
      return next(error);
    }
  },
);

app.patch(
  "/tablet-doses/:dose_id",
  requireParentAuth,
  requireJsonBody,
  async (req, res, next) => {
    const requestFields = Object.keys(req.body);

    // Validate report action
    if (!requirePositiveIntegerParam(req, res, "dose_id")) return;

    if (
      requestFields.length !== 1 ||
      !Object.prototype.hasOwnProperty.call(req.body, "status") ||
      req.body.status !== "taken"
    ) {
      return res.status(400).json({
        message: "Only status: taken is allowed",
      });
    }

    try {
      // Verify parent can report dose
      const doseResult = await pool.query(
        "SELECT td.dose_id, td.status FROM tablet_doses td INNER JOIN tablet_courses tc ON td.course_id = tc.course_id INNER JOIN student_parents sp ON tc.student_id = sp.student_id INNER JOIN parents p ON p.parent_id = sp.parent_id WHERE td.dose_id = $1 AND sp.parent_id = $2 AND sp.status = 'verified' AND p.phone_verified_at IS NOT NULL",
        [Number(req.params.dose_id), Number(req.parent_id)],
      );

      if (doseResult.rows.length === 0) {
        return res.status(404).json({
          message: "Tablet dose not found",
        });
      }

      if (doseResult.rows[0].status !== "scheduled") {
        return res.status(400).json({
          message: "Tablet dose has already been reported",
        });
      }

      // Mark dose as taken only when the authenticated parent owns the linked student.
      const result = await pool.query(
        "UPDATE tablet_doses td SET status = 'taken', taken_at = now(), reported_by = $1 FROM tablet_courses tc INNER JOIN student_parents sp ON tc.student_id = sp.student_id INNER JOIN parents p ON p.parent_id = sp.parent_id WHERE td.course_id = tc.course_id AND td.dose_id = $2 AND td.status = 'scheduled' AND sp.parent_id = $1 AND sp.status = 'verified' AND p.phone_verified_at IS NOT NULL RETURNING td.dose_id, td.course_id, td.scheduled_date, td.status, td.taken_at, td.reported_by",
        [Number(req.parent_id), Number(req.params.dose_id)],
      );

      if (result.rows.length === 0) {
        return res.status(400).json({
          message: "Tablet dose has already been reported",
        });
      }

      return res.status(200).json({
        tablet_dose: result.rows[0],
      });
    } catch (error) {
      // Handle database constraint errors
      if (error.code === "23503" || error.code === "23514") {
        return res.status(400).json({
          message: "Invalid tablet dose data",
        });
      }

      return next(error);
    }
  },
);

app.get("/hb-tests", requireSchoolAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT h.test_id, h.student_id, h.test_date, h.hb_level, h.recorded_by, h.created_at, s.first_name, s.last_name, s.roll_number, c.classroom_id, c.class_name, c.grade_name, c.section_name FROM hb_tests h INNER JOIN students s ON h.student_id = s.student_id INNER JOIN classrooms c ON s.classroom_id = c.classroom_id WHERE c.school_id = $1 ORDER BY h.test_date DESC, h.created_at DESC",
      [req.school_id],
    );
    return res.status(200).json({ hb_tests: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get("/school/tablet-courses", requireSchoolAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT
        tc.course_id,
        tc.student_id,
        tc.test_id,
        tc.start_date,
        tc.end_date,
        tc.created_at,
        s.first_name,
        s.last_name,
        s.roll_number,
        s.is_flagged,
        c.classroom_id,
        c.class_name,
        c.grade_name,
        c.section_name,
        h.hb_level,
        h.test_date,
        COUNT(td.dose_id)::int AS total_doses,
        COUNT(CASE WHEN td.status = 'taken' THEN 1 END)::int AS taken_doses,
        COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date < CURRENT_DATE THEN 1 END)::int AS missed_doses,
        COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date >= CURRENT_DATE THEN 1 END)::int AS upcoming_doses
      FROM tablet_courses tc
      INNER JOIN students s ON tc.student_id = s.student_id
      INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
      LEFT JOIN hb_tests h ON tc.test_id = h.test_id
      LEFT JOIN tablet_doses td ON tc.course_id = td.course_id
      WHERE c.school_id = $1
      GROUP BY tc.course_id, tc.student_id, tc.test_id, tc.start_date, tc.end_date, tc.created_at,
               s.first_name, s.last_name, s.roll_number, s.is_flagged,
               c.classroom_id, c.class_name, c.grade_name, c.section_name,
               h.hb_level, h.test_date
      ORDER BY tc.created_at DESC`,
      [req.school_id],
    );
    return res.status(200).json({ tablet_courses: result.rows });
  } catch (error) {
    return next(error);
  }
});

app.get("/school/reports", requireSchoolAuth, async (req, res, next) => {
  try {
    const schoolId = req.school_id;

    const studentStatsResult = await pool.query(
      `SELECT
        COUNT(s.student_id)::int AS total_students,
        COUNT(CASE WHEN s.is_flagged THEN 1 END)::int AS flagged_students
      FROM students s
      INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
      WHERE c.school_id = $1`,
      [schoolId],
    );

    const classroomCountResult = await pool.query(
      "SELECT COUNT(classroom_id)::int AS total_classrooms FROM classrooms WHERE school_id = $1",
      [schoolId],
    );

    const hbStatsResult = await pool.query(
      `SELECT COUNT(h.test_id)::int AS total_hb_tests
      FROM hb_tests h
      INNER JOIN students s ON h.student_id = s.student_id
      INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
      WHERE c.school_id = $1`,
      [schoolId],
    );

    const courseStatsResult = await pool.query(
      `SELECT
        COUNT(tc.course_id)::int AS total_courses,
        COUNT(CASE WHEN tc.end_date >= CURRENT_DATE THEN 1 END)::int AS active_courses,
        COUNT(CASE WHEN tc.end_date < CURRENT_DATE THEN 1 END)::int AS completed_courses
      FROM tablet_courses tc
      INNER JOIN students s ON tc.student_id = s.student_id
      INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
      WHERE c.school_id = $1`,
      [schoolId],
    );

    const doseStatsResult = await pool.query(
      `SELECT
        COUNT(td.dose_id)::int AS total_doses,
        COUNT(CASE WHEN td.status = 'taken' THEN 1 END)::int AS taken_doses,
        COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date < CURRENT_DATE THEN 1 END)::int AS missed_doses,
        COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date >= CURRENT_DATE THEN 1 END)::int AS upcoming_doses
      FROM tablet_doses td
      INNER JOIN tablet_courses tc ON td.course_id = tc.course_id
      INNER JOIN students s ON tc.student_id = s.student_id
      INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
      WHERE c.school_id = $1`,
      [schoolId],
    );

    const classroomBreakdownResult = await pool.query(
      `SELECT
        c.classroom_id,
        c.class_name,
        c.grade_name,
        c.section_name,
        COUNT(DISTINCT s.student_id)::int AS student_count,
        COUNT(DISTINCT CASE WHEN s.is_flagged THEN s.student_id END)::int AS flagged_count,
        COUNT(DISTINCT tc.course_id)::int AS course_count,
        COUNT(CASE WHEN td.status = 'taken' THEN 1 END)::int AS taken_doses,
        COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date < CURRENT_DATE THEN 1 END)::int AS missed_doses
      FROM classrooms c
      LEFT JOIN students s ON s.classroom_id = c.classroom_id
      LEFT JOIN tablet_courses tc ON tc.student_id = s.student_id
      LEFT JOIN tablet_doses td ON td.course_id = tc.course_id
      WHERE c.school_id = $1
      GROUP BY c.classroom_id, c.class_name, c.grade_name, c.section_name
      ORDER BY c.grade_name ASC, c.section_name ASC, c.class_name ASC`,
      [schoolId],
    );

    const followUpResult = await pool.query(
      `SELECT
        s.student_id,
        s.first_name,
        s.last_name,
        s.roll_number,
        s.is_flagged,
        c.classroom_id,
        c.class_name,
        c.grade_name,
        c.section_name,
        COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date < CURRENT_DATE THEN 1 END)::int AS missed_doses,
        COUNT(CASE WHEN td.status = 'taken' THEN 1 END)::int AS taken_doses,
        latest_hb.hb_level AS latest_hb_level,
        latest_hb.test_date AS latest_hb_date
      FROM students s
      INNER JOIN classrooms c ON s.classroom_id = c.classroom_id
      LEFT JOIN tablet_courses tc ON tc.student_id = s.student_id
      LEFT JOIN tablet_doses td ON td.course_id = tc.course_id
      LEFT JOIN LATERAL (
        SELECT hb_level, test_date
        FROM hb_tests
        WHERE student_id = s.student_id
        ORDER BY test_date DESC, created_at DESC
        LIMIT 1
      ) latest_hb ON true
      WHERE c.school_id = $1
      GROUP BY s.student_id, s.first_name, s.last_name, s.roll_number, s.is_flagged,
               c.classroom_id, c.class_name, c.grade_name, c.section_name,
               latest_hb.hb_level, latest_hb.test_date
      HAVING s.is_flagged = true OR COUNT(CASE WHEN td.status = 'scheduled' AND td.scheduled_date < CURRENT_DATE THEN 1 END) > 0
      ORDER BY s.is_flagged DESC, missed_doses DESC, s.last_name ASC`,
      [schoolId],
    );

    const studentStats = studentStatsResult.rows[0] || {
      total_students: 0,
      flagged_students: 0,
    };
    const classroomCount = classroomCountResult.rows[0]
      ? classroomCountResult.rows[0].total_classrooms
      : 0;
    const hbStats = hbStatsResult.rows[0] || { total_hb_tests: 0 };
    const courseStats = courseStatsResult.rows[0] || {
      total_courses: 0,
      active_courses: 0,
      completed_courses: 0,
    };
    const doseStats = doseStatsResult.rows[0] || {
      total_doses: 0,
      taken_doses: 0,
      missed_doses: 0,
      upcoming_doses: 0,
    };

    const evaluatedDoses = doseStats.taken_doses + doseStats.missed_doses;
    const adherenceRate =
      evaluatedDoses > 0
        ? Math.round((doseStats.taken_doses / evaluatedDoses) * 100)
        : null;

    return res.status(200).json({
      summary: {
        total_students: studentStats.total_students,
        flagged_students: studentStats.flagged_students,
        total_classrooms: classroomCount,
        total_hb_tests: hbStats.total_hb_tests,
        total_courses: courseStats.total_courses,
        active_courses: courseStats.active_courses,
        completed_courses: courseStats.completed_courses,
        total_doses: doseStats.total_doses,
        taken_doses: doseStats.taken_doses,
        missed_doses: doseStats.missed_doses,
        upcoming_doses: doseStats.upcoming_doses,
        adherence_rate: adherenceRate,
      },
      classrooms: classroomBreakdownResult.rows,
      follow_up_queue: followUpResult.rows,
    });
  } catch (error) {
    return next(error);
  }
});

// Handle unknown routes
app.use((req, res) => {
  res.status(404).json({
    message: "Route not found",
  });
});

// Global error handler
app.use((err, req, res, next) => {
  if (
    err instanceof SyntaxError &&
    err.status === 400 &&
    err.body !== undefined
  ) {
    return res.status(400).json({
      message: "Invalid JSON body",
    });
  }

  console.error("Server error:", err.message);

  res.status(500).json({
    message: "Internal server error",
  });
});

function validateStartupEnvironment() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.trim() === "") {
    throw new Error("JWT_SECRET is required to start the API");
  }

  if (!process.env.DATABASE_URL || process.env.DATABASE_URL.trim() === "") {
    throw new Error("DATABASE_URL is required to start the API");
  }

  if (
    process.env.NODE_ENV === "production" &&
    (!process.env.CORS_ORIGINS || process.env.CORS_ORIGINS.trim() === "")
  ) {
    throw new Error("CORS_ORIGINS is required in production");
  }

  validateDemoParentOtpConfiguration();
}

async function startServer() {
  try {
    validateStartupEnvironment();

    try {
      await verifyDatabaseConnection();
    } catch (error) {
      throw new Error("Database connection failed");
    }

    server = app.listen(PORT, "0.0.0.0", () => {
      console.log(`API running on port ${PORT}`);
    });
  } catch (error) {
    console.error("API startup failed:", error.message);
    try {
      await pool.end();
    } catch (poolError) {
      console.error("Database pool shutdown failed during startup");
    }
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

// Graceful shutdown
async function closeDatabasePool() {
  try {
    await pool.end();
  } catch (error) {
    console.error("Database pool shutdown failed");
  }
}

async function shutdown() {
  if (shutdownInProgress) {
    return;
  }

  shutdownInProgress = true;
  const shutdownTimeout = setTimeout(() => {
    console.error("Graceful shutdown timed out");
    process.exit(1);
  }, 10000);

  if (!server) {
    await closeDatabasePool();
    clearTimeout(shutdownTimeout);
    process.exit(0);
  }

  server.close(async () => {
    await closeDatabasePool();
    clearTimeout(shutdownTimeout);
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

module.exports = {
  app,
  pool,
};
