const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const MOCK_OTP_DELIVERY_HISTORY_LIMIT = 20;
const MISSING_CONTACT_PLACEHOLDER_PATTERN = /^\+91-00000-\d{5}$/;

const parentOtpResendStore = new Map();
const mockOtpDeliveries = [];

function canReturnDevelopmentOtp() {
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_DEV_OTP === "true"
  );
}

function getDemoParentOtpConfig(env = process.env) {
  const enabledValue = typeof env.DEMO_PARENT_OTP_ENABLED === "string"
    ? env.DEMO_PARENT_OTP_ENABLED.trim().toLowerCase()
    : "";

  if (enabledValue === "" || enabledValue === "false") {
    return {
      enabled: false,
      otp: "",
      phoneNumbers: new Set(),
    };
  }

  if (enabledValue !== "true") {
    throw new Error(
      "DEMO_PARENT_OTP_ENABLED must be either true or false.",
    );
  }

  const otp = typeof env.DEMO_PARENT_OTP === "string"
    ? env.DEMO_PARENT_OTP.trim()
    : "";
  if (!/^\d{6}$/.test(otp)) {
    throw new Error(
      "DEMO_PARENT_OTP must be exactly six digits when demo parent OTP is enabled.",
    );
  }

  const rawPhoneNumbers = typeof env.DEMO_PARENT_PHONE_NUMBERS === "string"
    ? env.DEMO_PARENT_PHONE_NUMBERS.trim()
    : "";
  if (!rawPhoneNumbers) {
    throw new Error(
      "DEMO_PARENT_PHONE_NUMBERS is required when demo parent OTP is enabled.",
    );
  }

  const phoneNumbers = new Set();
  const configuredPhoneNumbers = rawPhoneNumbers.split(",");
  for (let index = 0; index < configuredPhoneNumbers.length; index += 1) {
    const configuredPhoneNumber = configuredPhoneNumbers[index].trim();
    const validation = validateIndianMobileNumber(configuredPhoneNumber);

    if (
      !validation.valid ||
      validation.normalized !== configuredPhoneNumber
    ) {
      throw new Error(
        `DEMO_PARENT_PHONE_NUMBERS entry ${index + 1} must be a unique normalized Indian phone number in +91XXXXXXXXXX format.`,
      );
    }

    if (phoneNumbers.has(configuredPhoneNumber)) {
      throw new Error(
        `DEMO_PARENT_PHONE_NUMBERS entry ${index + 1} is duplicated.`,
      );
    }

    phoneNumbers.add(configuredPhoneNumber);
  }

  return {
    enabled: true,
    otp,
    phoneNumbers,
  };
}

function validateDemoParentOtpConfiguration(env = process.env) {
  return getDemoParentOtpConfig(env);
}

function normalizePhoneNumber(phoneNumber) {
  const result = validateIndianMobileNumber(phoneNumber);
  return result.normalized || (typeof phoneNumber === "string" ? phoneNumber.trim() : "");
}

function isMissingContactPlaceholder(phoneNumber) {
  return (
    typeof phoneNumber === "string" &&
    MISSING_CONTACT_PLACEHOLDER_PATTERN.test(phoneNumber.trim())
  );
}

function isValidPhoneNumber(phoneNumber) {
  return validateIndianMobileNumber(phoneNumber).valid;
}

function validateIndianMobileNumber(phoneNumber) {
  if (typeof phoneNumber !== "string" || phoneNumber.trim() === "") {
    return { valid: false, reason: "required", normalized: "" };
  }

  const value = phoneNumber.trim();
  if (!/^[0-9+().\-\s]+$/.test(value) || /[+]/.test(value.slice(1)) || /^[.\-]|[.\-]$/.test(value) || /[+][().\-]|[().\-]\s*[+]/.test(value) || /[().\-]{2,}/.test(value)) {
    return { valid: false, reason: "format", normalized: "" };
  }

  const compact = value.replace(/[\s().-]/g, "");
  let nationalNumber = compact;
  if (compact.startsWith("+91")) {
    nationalNumber = compact.slice(3);
  } else if (compact.startsWith("+")) {
    return { valid: false, reason: "country_code", normalized: "" };
  } else if (compact.length === 12 && compact.startsWith("91")) {
    return { valid: false, reason: "country_code", normalized: "" };
  }

  if (nationalNumber.length !== 10) {
    return { valid: false, reason: "incomplete", normalized: "" };
  }
  if (!/^[0-9]+$/.test(nationalNumber)) {
    return { valid: false, reason: "format", normalized: "" };
  }
  if (!/^[6-9]/.test(nationalNumber)) {
    return { valid: false, reason: "prefix", normalized: "" };
  }
  return { valid: true, reason: "", normalized: `+91${nationalNumber}` };
}

function getOtpSmsProvider() {
  return (process.env.OTP_SMS_PROVIDER || "").trim().toLowerCase();
}

function isMockOtpSmsProviderEnabled() {
  return getOtpSmsProvider() === "mock";
}

function isTwilioOtpSmsProviderConfigured(env = process.env) {
  return (
    getOtpSmsProvider() === "twilio" &&
    Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER)
  );
}

function isOtpSmsDeliveryConfigured(env = process.env) {
  return (
    canReturnDevelopmentOtp() ||
    (env.NODE_ENV !== "production" && isMockOtpSmsProviderEnabled()) ||
    isTwilioOtpSmsProviderConfigured(env)
  );
}

async function sendOtpSms(phoneNumber, otp, { fetchImpl = fetch, env = process.env } = {}) {
  const provider = getOtpSmsProvider();

  if (provider === "mock") {
    if (process.env.NODE_ENV === "production") {
      const error = new Error("OTP delivery is not configured");
      error.code = "OTP_DELIVERY_NOT_CONFIGURED";
      throw error;
    }

    mockOtpDeliveries.push({
      phone_number: normalizePhoneNumber(phoneNumber),
      sent_at: Date.now(),
    });

    if (mockOtpDeliveries.length > MOCK_OTP_DELIVERY_HISTORY_LIMIT) {
      mockOtpDeliveries.splice(
        0,
        mockOtpDeliveries.length - MOCK_OTP_DELIVERY_HISTORY_LIMIT,
      );
    }

    return;
  }

  if (provider === "twilio") {
    if (!isTwilioOtpSmsProviderConfigured(env)) {
      const error = new Error("OTP delivery is not configured");
      error.code = "OTP_DELIVERY_NOT_CONFIGURED";
      throw error;
    }

    const accountSid = encodeURIComponent(env.TWILIO_ACCOUNT_SID);
    const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64");
    const body = new URLSearchParams({
      From: env.TWILIO_FROM_NUMBER,
      To: normalizePhoneNumber(phoneNumber),
      Body: `Your Anemia Tracker verification code is ${otp}. It expires in 5 minutes.`,
    });
    const response = await fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      },
    );

    if (!response.ok) {
      const error = new Error("OTP delivery failed");
      error.code = "OTP_DELIVERY_FAILED";
      throw error;
    }

    return;
  }

  const error = new Error("OTP delivery is not configured");
  error.code = "OTP_DELIVERY_NOT_CONFIGURED";
  throw error;
}

function pruneExpiredOtpCooldowns(now = Date.now()) {
  for (const [phoneNumber, cooldownExpiresAt] of parentOtpResendStore) {
    if (now >= cooldownExpiresAt) {
      parentOtpResendStore.delete(phoneNumber);
    }
  }
}

function getOtpCooldownState(phoneNumber, now = Date.now()) {
  pruneExpiredOtpCooldowns(now);

  const normalizedPhoneNumber = normalizePhoneNumber(phoneNumber);
  const cooldownExpiresAt = parentOtpResendStore.get(normalizedPhoneNumber) || 0;

  if (now < cooldownExpiresAt) {
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil((cooldownExpiresAt - now) / 1000),
    };
  }

  return {
    allowed: true,
    retryAfterSeconds: 0,
  };
}

function recordOtpRequestCooldown(phoneNumber, now = Date.now()) {
  parentOtpResendStore.set(
    normalizePhoneNumber(phoneNumber),
    now + OTP_RESEND_COOLDOWN_MS,
  );
}

function createOtpRequestSuccessResponse(otp) {
  const response = {
    message: "If the number is registered and eligible, an OTP can be requested.",
    expires_in_seconds: 300,
  };

  if (canReturnDevelopmentOtp() && otp) {
    response.otp = otp;
  }

  return response;
}

module.exports = {
  MOCK_OTP_DELIVERY_HISTORY_LIMIT,
  canReturnDevelopmentOtp,
  createOtpRequestSuccessResponse,
  getOtpCooldownState,
  getDemoParentOtpConfig,
  getOtpSmsProvider,
  isMockOtpSmsProviderEnabled,
  isMissingContactPlaceholder,
  isTwilioOtpSmsProviderConfigured,
  isOtpSmsDeliveryConfigured,
  mockOtpDeliveries,
  normalizePhoneNumber,
  isValidPhoneNumber,
  validateIndianMobileNumber,
  parentOtpResendStore,
  pruneExpiredOtpCooldowns,
  recordOtpRequestCooldown,
  sendOtpSms,
  validateDemoParentOtpConfiguration,
};
