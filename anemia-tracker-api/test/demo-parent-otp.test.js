const assert = require("node:assert/strict");
const Module = require("node:module");
const { after, before, beforeEach, test } = require("node:test");

const otpHelpers = require("../otp");

const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  DEMO_PARENT_OTP: process.env.DEMO_PARENT_OTP,
  DEMO_PARENT_OTP_ENABLED: process.env.DEMO_PARENT_OTP_ENABLED,
  DEMO_PARENT_PHONE_NUMBERS: process.env.DEMO_PARENT_PHONE_NUMBERS,
  JWT_SECRET: process.env.JWT_SECRET,
  NODE_ENV: process.env.NODE_ENV,
  OTP_SMS_PROVIDER: process.env.OTP_SMS_PROVIDER,
};

process.env.DATABASE_URL = "postgres://unit-test";
process.env.JWT_SECRET = "unit-test-secret";

const originalLoad = Module._load;
Module._load = function loadWithoutDotenv(request, parent, isMain) {
  if (request === "dotenv") {
    return {
      config() {
        return {};
      },
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

const { app, pool } = require("../index");
Module._load = originalLoad;
const originalPoolQuery = pool.query.bind(pool);
let server;
let baseUrl;

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function request(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  return {
    status: response.status,
    body: await response.json(),
  };
}

function configureDemo(phoneNumber = "+919876543210", otp = "246810") {
  process.env.DEMO_PARENT_OTP_ENABLED = "true";
  process.env.DEMO_PARENT_OTP = otp;
  process.env.DEMO_PARENT_PHONE_NUMBERS = phoneNumber;
}

function stubActiveParent(parentId = 123) {
  pool.query = async (sql) => {
    if (sql.includes("SELECT parent_id FROM parents WHERE") && sql.includes("status = 'active'")) {
      return {
        rows: [{ parent_id: parentId }],
      };
    }

    if (sql.includes("UPDATE parents SET") && sql.includes("status = 'active'")) {
      return {
        rows: [{ parent_id: parentId }],
      };
    }

    throw new Error(`Unexpected query in demo OTP test: ${sql}`);
  };
}

function stubInactiveParent() {
  pool.query = async (sql) => {
    if (sql.includes("SELECT parent_id FROM parents WHERE") && sql.includes("status = 'active'")) {
      return { rows: [] };
    }

    throw new Error(`Unexpected query in inactive demo OTP test: ${sql}`);
  };
}

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  otpHelpers.parentOtpResendStore.clear();
  otpHelpers.mockOtpDeliveries.length = 0;
  pool.query = originalPoolQuery;
  delete process.env.DEMO_PARENT_OTP;
  delete process.env.DEMO_PARENT_OTP_ENABLED;
  delete process.env.DEMO_PARENT_PHONE_NUMBERS;
  delete process.env.OTP_SMS_PROVIDER;
  process.env.NODE_ENV = "production";
});

after(async () => {
  restoreEnv();
  Module._load = originalLoad;
  pool.query = originalPoolQuery;

  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  await pool.end();
});

test("demo login verifies the fixed OTP, does not expose it, and rejects replay", async () => {
  configureDemo("+919876543210");
  stubActiveParent(321);

  const requestResponse = await request("/parents/login/request-otp", {
    phone_number: "+91 98765-43210",
  });

  assert.equal(requestResponse.status, 200);
  assert.deepEqual(requestResponse.body, {
    message: "If the number is registered and eligible, an OTP can be requested.",
    expires_in_seconds: 300,
  });
  assert.equal(otpHelpers.mockOtpDeliveries.length, 0);

  const verifyResponse = await request("/parents/login/verify-otp", {
    phone_number: "+919876543210",
    otp: "246810",
  });

  assert.equal(verifyResponse.status, 200);
  assert.equal(verifyResponse.body.parent_id, 321);
  assert.match(verifyResponse.body.token, /^ey/);

  const replayResponse = await request("/parents/login/verify-otp", {
    phone_number: "+919876543210",
    otp: "246810",
  });

  assert.deepEqual(replayResponse, {
    status: 401,
    body: { message: "Invalid or expired OTP" },
  });
});

test("incorrect demo OTP is rejected while the challenge remains usable", async () => {
  configureDemo("+919876543211");
  stubActiveParent(322);

  const requestResponse = await request("/parents/login/request-otp", {
    phone_number: "+919876543211",
  });
  assert.equal(requestResponse.status, 200);

  const incorrectResponse = await request("/parents/login/verify-otp", {
    phone_number: "+919876543211",
    otp: "000000",
  });
  assert.deepEqual(incorrectResponse, {
    status: 401,
    body: { message: "Invalid or expired OTP" },
  });

  const correctResponse = await request("/parents/login/verify-otp", {
    phone_number: "+919876543211",
    otp: "246810",
  });
  assert.equal(correctResponse.status, 200);
});

test("a phone outside the demo allowlist cannot use the fixed OTP", async () => {
  configureDemo("+919876543212");
  let queryCount = 0;
  pool.query = async () => {
    queryCount += 1;
    throw new Error("Unauthorized demo phone must not query the database without an SMS provider");
  };

  const requestResponse = await request("/parents/login/request-otp", {
    phone_number: "+919876543213",
  });
  assert.deepEqual(requestResponse, {
    status: 503,
    body: { message: "OTP delivery is not configured" },
  });
  assert.equal(queryCount, 0);

  const verifyResponse = await request("/parents/login/verify-otp", {
    phone_number: "+919876543213",
    otp: "246810",
  });
  assert.deepEqual(verifyResponse, {
    status: 401,
    body: { message: "Invalid or expired OTP" },
  });
});

test("inactive demo parents do not receive a demo OTP", async () => {
  configureDemo("+919876543214");
  stubInactiveParent();

  const requestResponse = await request("/parents/login/request-otp", {
    phone_number: "+919876543214",
  });
  assert.deepEqual(requestResponse, {
    status: 200,
    body: {
      message: "If the number is registered and eligible, an OTP can be requested.",
      expires_in_seconds: 300,
    },
  });

  const verifyResponse = await request("/parents/login/verify-otp", {
    phone_number: "+919876543214",
    otp: "246810",
  });
  assert.deepEqual(verifyResponse, {
    status: 401,
    body: { message: "Invalid or expired OTP" },
  });
});

test("expired demo OTPs are rejected", async () => {
  configureDemo("+919876543215");
  stubActiveParent(323);

  const originalDateNow = Date.now;
  Date.now = () => 1000;

  try {
    const requestResponse = await request("/parents/login/request-otp", {
      phone_number: "+919876543215",
    });
    assert.equal(requestResponse.status, 200);

    Date.now = () => 1000 + 5 * 60 * 1000 + 1;
    const verifyResponse = await request("/parents/login/verify-otp", {
      phone_number: "+919876543215",
      otp: "246810",
    });

    assert.deepEqual(verifyResponse, {
      status: 401,
      body: { message: "Invalid or expired OTP" },
    });
  } finally {
    Date.now = originalDateNow;
  }
});

test("demo mode is disabled by default and invalid enabled configuration fails closed", () => {
  assert.equal(otpHelpers.getDemoParentOtpConfig({}).enabled, false);

  assert.throws(
    () => otpHelpers.getDemoParentOtpConfig({
      DEMO_PARENT_OTP_ENABLED: "true",
      DEMO_PARENT_OTP: "12345",
      DEMO_PARENT_PHONE_NUMBERS: "+919876543210",
    }),
    /DEMO_PARENT_OTP must be exactly six digits/,
  );

  assert.throws(
    () => otpHelpers.getDemoParentOtpConfig({
      DEMO_PARENT_OTP_ENABLED: "true",
      DEMO_PARENT_OTP: "246810",
      DEMO_PARENT_PHONE_NUMBERS: "+91-98765-43210",
    }),
    /must be a unique normalized Indian phone number/,
  );
});
