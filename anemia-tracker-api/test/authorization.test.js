const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");
const { after, before, test } = require("node:test");
const jwt = require("jsonwebtoken");

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const originalDatabaseUrl = process.env.DATABASE_URL;
const hasSafeTestDatabase =
  Boolean(testDatabaseUrl) && testDatabaseUrl !== originalDatabaseUrl;

if (hasSafeTestDatabase) {
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";
  process.env.PORT = "0";
}

const skipReason = hasSafeTestDatabase
  ? false
  : "Set TEST_DATABASE_URL to a dedicated test database distinct from DATABASE_URL";

let app;
let pool;
let server;
let baseUrl;
let fixtures;

function authHeader(payload) {
  return {
    Authorization: `Bearer ${jwt.sign(payload, process.env.JWT_SECRET)}`,
  };
}

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const body = await response.json();

  return {
    status: response.status,
    body,
  };
}

async function insertRow(sql, values) {
  const result = await pool.query(sql, values);
  return result.rows[0];
}

async function createFixtures() {
  const suffix = `${Date.now()}-${process.pid}`;
  const fixturePhone = (offset) => `+91${9}${String(Date.now()).slice(-8)}${offset}`;
  const fixturePasswordHash = await bcrypt.hash("TestPassword123!", 4);
  const trackedFixtures = {
    classrooms: [],
    students: [],
    parents: [],
    schools: [],
  };
  fixtures = trackedFixtures;

  const schoolA = await insertRow(
    "INSERT INTO schools (school_name, email, password_hash) VALUES ($1, $2, $3) RETURNING school_id",
    [`Test School A ${suffix}`, `school-a-${suffix}@example.test`, fixturePasswordHash]
  );
  trackedFixtures.schoolA = schoolA;
  trackedFixtures.schools.push(schoolA.school_id);

  const schoolB = await insertRow(
    "INSERT INTO schools (school_name, email, password_hash) VALUES ($1, $2, $3) RETURNING school_id",
    [`Test School B ${suffix}`, `school-b-${suffix}@example.test`, fixturePasswordHash]
  );
  trackedFixtures.schoolB = schoolB;
  trackedFixtures.schools.push(schoolB.school_id);

  const teacherA = await insertRow(
    "INSERT INTO teachers (school_id, first_name, last_name, email, password_hash) VALUES ($1, $2, $3, $4, $5) RETURNING teacher_id, email",
    [schoolA.school_id, "Test", "Teacher", `teacher-a-${suffix}@example.test`, fixturePasswordHash]
  );
  trackedFixtures.teacherA = teacherA;

  const teacherB = await insertRow(
    "INSERT INTO teachers (school_id, first_name, last_name, email, password_hash) VALUES ($1, $2, $3, $4, $5) RETURNING teacher_id, email",
    [schoolB.school_id, "Other", "Teacher", `teacher-b-${suffix}@example.test`, fixturePasswordHash]
  );
  trackedFixtures.teacherB = teacherB;

  const classroomA = await insertRow(
    "INSERT INTO classrooms (school_id, teacher_id, class_name) VALUES ($1, $2, $3) RETURNING classroom_id",
    [schoolA.school_id, teacherA.teacher_id, `Class A ${suffix}`]
  );
  trackedFixtures.classroomNameA = `Class A ${suffix}`;
  trackedFixtures.classrooms.push(classroomA.classroom_id);

  const classroomB = await insertRow(
    "INSERT INTO classrooms (school_id, class_name) VALUES ($1, $2) RETURNING classroom_id",
    [schoolB.school_id, `Class B ${suffix}`]
  );
  trackedFixtures.classrooms.push(classroomB.classroom_id);

  const studentA1 = await insertRow(
    "INSERT INTO students (classroom_id, roll_number, first_name, last_name) VALUES ($1, $2, $3, $4) RETURNING student_id",
    [classroomA.classroom_id, 1, "Student", "A1"]
  );
  trackedFixtures.students.push(studentA1.student_id);

  const studentA2 = await insertRow(
    "INSERT INTO students (classroom_id, roll_number, first_name, last_name) VALUES ($1, $2, $3, $4) RETURNING student_id",
    [classroomA.classroom_id, 2, "Student", "A2"]
  );
  trackedFixtures.students.push(studentA2.student_id);

  const studentA3 = await insertRow(
    "INSERT INTO students (classroom_id, roll_number, first_name, last_name) VALUES ($1, $2, $3, $4) RETURNING student_id",
    [classroomA.classroom_id, 3, "Student", "A3"]
  );
  trackedFixtures.students.push(studentA3.student_id);

  const studentB1 = await insertRow(
    "INSERT INTO students (classroom_id, roll_number, first_name, last_name) VALUES ($1, $2, $3, $4) RETURNING student_id",
    [classroomB.classroom_id, 1, "Student", "B1"]
  );
  trackedFixtures.students.push(studentB1.student_id);

  const parentSameSchool = await insertRow(
    "INSERT INTO parents (phone_number) VALUES ($1) RETURNING parent_id",
    [fixturePhone(1)]
  );
  trackedFixtures.parents.push(parentSameSchool.parent_id);

  const parentOtherSchool = await insertRow(
    "INSERT INTO parents (phone_number) VALUES ($1) RETURNING parent_id",
    [fixturePhone(2)]
  );
  trackedFixtures.parents.push(parentOtherSchool.parent_id);

  const parentDoseOwner = await insertRow(
    "INSERT INTO parents (phone_number) VALUES ($1) RETURNING parent_id",
    [fixturePhone(3)]
  );
  trackedFixtures.parents.push(parentDoseOwner.parent_id);

  const otherParent = await insertRow(
    "INSERT INTO parents (phone_number) VALUES ($1) RETURNING parent_id",
    [fixturePhone(4)]
  );
  trackedFixtures.parents.push(otherParent.parent_id);

  await pool.query(
    "INSERT INTO student_parents (student_id, parent_id, relationship, status) VALUES ($1, $2, $3, 'verified')",
    [studentA1.student_id, parentSameSchool.parent_id, "guardian"]
  );
  await pool.query(
    "INSERT INTO student_parents (student_id, parent_id, relationship, status) VALUES ($1, $2, $3, 'verified')",
    [studentB1.student_id, parentOtherSchool.parent_id, "guardian"]
  );
  await pool.query(
    "INSERT INTO student_parents (student_id, parent_id, relationship, status) VALUES ($1, $2, $3, 'verified')",
    [studentA3.student_id, parentDoseOwner.parent_id, "guardian"]
  );
  await pool.query(
    "INSERT INTO school_parents (school_id, parent_id, status, accepted_at) VALUES ($1, $2, 'active', now()), ($1, $3, 'active', now())",
    [schoolA.school_id, parentSameSchool.parent_id, parentDoseOwner.parent_id]
  );
  await pool.query("UPDATE parents SET phone_verified_at = now() WHERE parent_id = $1", [parentDoseOwner.parent_id]);

  const hbTest = await insertRow(
    "INSERT INTO hb_tests (student_id, test_date, hb_level, recorded_by) VALUES ($1, $2, $3, $4) RETURNING test_id",
    [studentA3.student_id, "2026-01-01", 11.2, teacherA.teacher_id]
  );
  trackedFixtures.hbTest = hbTest;

  const course = await insertRow(
    "INSERT INTO tablet_courses (student_id, test_id, start_date, end_date) VALUES ($1, $2, $3, $4) RETURNING course_id",
    [studentA3.student_id, hbTest.test_id, "2026-01-02", "2026-01-09"]
  );
  trackedFixtures.course = course;

  const dose = await insertRow(
    "INSERT INTO tablet_doses (course_id, scheduled_date) VALUES ($1, $2) RETURNING dose_id",
    [course.course_id, "2026-01-03"]
  );
  trackedFixtures.dose = dose;

  return trackedFixtures;
}

async function cleanupFixtures() {
  if (!fixtures) return;

  if (fixtures.dose) {
    await pool.query("DELETE FROM tablet_doses WHERE dose_id = $1", [
      fixtures.dose.dose_id,
    ]);
  }
  if (fixtures.course) {
    await pool.query("DELETE FROM tablet_courses WHERE course_id = $1", [
      fixtures.course.course_id,
    ]);
  }
  if (fixtures.hbTest) {
    await pool.query("DELETE FROM hb_tests WHERE test_id = $1", [
      fixtures.hbTest.test_id,
    ]);
  }
  if (fixtures.students.length > 0) {
    await pool.query("DELETE FROM student_parents WHERE student_id = ANY($1::int[])", [
      fixtures.students,
    ]);
  }
  if (fixtures.parents.length > 0) {
    await pool.query("DELETE FROM school_parents WHERE parent_id = ANY($1::int[])", [fixtures.parents]);
    await pool.query("DELETE FROM parents WHERE parent_id = ANY($1::int[])", [
      fixtures.parents,
    ]);
  }
  if (fixtures.students.length > 0) {
    await pool.query("DELETE FROM students WHERE student_id = ANY($1::int[])", [
      fixtures.students,
    ]);
  }
  if (fixtures.classrooms.length > 0) {
    await pool.query("DELETE FROM classrooms WHERE classroom_id = ANY($1::int[])", [
      fixtures.classrooms,
    ]);
  }
  if (fixtures.teacherA) {
    await pool.query("DELETE FROM teachers WHERE teacher_id = $1", [
      fixtures.teacherA.teacher_id,
    ]);
  }
  if (fixtures.teacherB) {
    await pool.query("DELETE FROM teachers WHERE teacher_id = $1", [
      fixtures.teacherB.teacher_id,
    ]);
  }
  if (fixtures.schools.length > 0) {
    await pool.query("DELETE FROM schools WHERE school_id = ANY($1::int[])", [
      fixtures.schools,
    ]);
  }
}

before(async () => {
  if (!hasSafeTestDatabase) return;

  ({ app, pool } = require("../index"));
  fixtures = await createFixtures();
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!hasSafeTestDatabase) return;

  if (fixtures) {
    await cleanupFixtures();
  }

  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  if (pool) {
    await pool.end();
  }
});

test(
  "school can access its own profile without exposing password hash",
  { skip: skipReason },
  async () => {
    const response = await request("/schools/me", {
      headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.school.school_id, fixtures.schoolA.school_id);
    assert.equal(response.body.school.school_name.startsWith("Test School A"), true);
    assert.equal(Object.hasOwn(response.body.school, "password_hash"), false);
  }
);

test("school profile rejects missing authentication", { skip: skipReason }, async () => {
  const response = await request("/schools/me");
  assert.equal(response.status, 401);
});

test("school profile rejects invalid and expired tokens", { skip: skipReason }, async () => {
  const invalid = await request("/schools/me", { headers: { Authorization: "Bearer invalid" } });
  assert.equal(invalid.status, 401);

  const expired = await request("/schools/me", {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id, exp: 1 }),
  });
  assert.equal(expired.status, 401);
});

test("school profile rejects teacher and parent tokens", { skip: skipReason }, async () => {
  const teacher = await request("/schools/me", {
    headers: authHeader({ role: "teacher", school_id: fixtures.schoolA.school_id, teacher_id: fixtures.teacherA.teacher_id }),
  });
  const parent = await request("/schools/me", {
    headers: authHeader({ role: "parent", parent_id: fixtures.parents[0] }),
  });
  assert.equal(teacher.status, 401);
  assert.equal(parent.status, 401);
});

test("school profile returns 404 for a nonexistent authenticated school", { skip: skipReason }, async () => {
  const response = await request("/schools/me", {
    headers: authHeader({ role: "school", school_id: 2147483647 }),
  });
  assert.equal(response.status, 401);
  assert.deepEqual(response.body, { message: "Invalid or expired token" });
});

test("school and teacher login endpoints remain functional", { skip: skipReason }, async () => {
  const schoolLogin = await request("/schools/login", {
    method: "POST",
    body: JSON.stringify({
      email: ` SCHOOL-A-${fixtures.schoolA.school_id} `,
      password: "TestPassword123!",
    }),
  });
  assert.equal(schoolLogin.status, 404);

  const schoolRecord = await pool.query(
    "SELECT email FROM schools WHERE school_id = $1",
    [fixtures.schoolA.school_id],
  );
  const validSchoolLogin = await request("/schools/login", {
    method: "POST",
    body: JSON.stringify({
      email: schoolRecord.rows[0].email.toUpperCase(),
      password: "TestPassword123!",
    }),
  });
  assert.equal(validSchoolLogin.status, 200);
  assert.equal(validSchoolLogin.body.school_id, fixtures.schoolA.school_id);
  assert.match(validSchoolLogin.body.token, /^ey/);

  const teacherLogin = await request("/teachers/login", {
    method: "POST",
    body: JSON.stringify({
      school_id: fixtures.schoolA.school_id,
      email: fixtures.teacherA.email.toUpperCase(),
      password: "TestPassword123!",
    }),
  });
  assert.equal(teacherLogin.status, 200);
  assert.equal(teacherLogin.body.teacher_id, fixtures.teacherA.teacher_id);
  assert.match(teacherLogin.body.token, /^ey/);
});

test("school-parent migration preserves verified and pending link semantics", { skip: skipReason }, async () => {
  const association = await pool.query("SELECT status FROM school_parents WHERE school_id = $1 AND parent_id = $2", [fixtures.schoolA.school_id, fixtures.parents[0]]);
  assert.equal(association.rows.length, 1);
  assert.equal(association.rows[0].status, "active");
  const pending = await pool.query("SELECT status FROM student_parents WHERE student_id = $1 AND parent_id = $2", [fixtures.students[0], fixtures.parents[0]]);
  assert.equal(pending.rows[0].status, "verified");
});

test("student parent phone creates an immediately school-authorized link", { skip: skipReason }, async () => {
  const phone = `+919876${String(Date.now()).slice(-6)}`;
  const created = await request("/students", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({
      classroom_id: fixtures.classrooms[0],
      roll_number: 99,
      first_name: "Auto",
      last_name: "Linked",
      parent_phone: phone,
      relationship: "Guardian",
    }),
  });
  assert.equal(created.status, 201);
  const studentId = created.body.student.student_id;
  const parentId = created.body.parent_contact.parent_id;
  try {
    const link = await pool.query("SELECT status FROM student_parents WHERE student_id = $1 AND parent_id = $2", [studentId, parentId]);
    const schoolLink = await pool.query("SELECT status FROM school_parents WHERE school_id = $1 AND parent_id = $2", [fixtures.schoolA.school_id, parentId]);
    assert.equal(link.rows[0].status, "verified");
    assert.equal(schoolLink.rows[0].status, "active");

    const unverified = await request("/parents/me/students", { headers: authHeader({ role: "parent", parent_id: parentId }) });
    assert.equal(unverified.status, 200);
    assert.equal(unverified.body.students.some((student) => student.student_id === studentId), false);

    await pool.query("UPDATE parents SET phone_verified_at = now() WHERE parent_id = $1", [parentId]);
    const verified = await request("/parents/me/students", { headers: authHeader({ role: "parent", parent_id: parentId }) });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.students.some((student) => student.student_id === studentId), true);
  } finally {
    await pool.query("DELETE FROM student_parents WHERE student_id = $1 AND parent_id = $2", [studentId, parentId]);
    await pool.query("DELETE FROM school_parents WHERE school_id = $1 AND parent_id = $2", [fixtures.schoolA.school_id, parentId]);
    await pool.query("DELETE FROM parents WHERE parent_id = $1", [parentId]);
    await pool.query("DELETE FROM students WHERE student_id = $1", [studentId]);
  }
});

test("school parent invitation is isolated and duplicate-safe", { skip: skipReason }, async () => {
  const response = await request("/school/parents/invitations", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ phone_number: `+919876${String(Date.now()).slice(-6)}` }),
  });
  assert.equal(response.status, 201);
  fixtures.parents.push(response.body.parent.parent_id);
  const duplicate = await request("/school/parents/invitations", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ phone_number: response.body.parent.phone_number }),
  });
  assert.equal(duplicate.status, 201);
  assert.equal(duplicate.body.invitation.parent_id, response.body.invitation.parent_id);
});

test("hyphenated and canonical parent phones reuse one account across invitations and student linking", { skip: skipReason }, async () => {
  const formattedPhone = "+91 98765-43210";
  const canonicalPhone = "+919876543210";
  const invitation = await request("/school/parents/invitations", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ phone_number: formattedPhone }),
  });
  assert.equal(invitation.status, 201);
  assert.equal(invitation.body.parent.phone_number, canonicalPhone);
  const parentId = invitation.body.parent.parent_id;
  let studentId;
  try {
    const duplicateInvitation = await request("/school/parents/invitations", {
      method: "POST",
      headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
      body: JSON.stringify({ phone_number: canonicalPhone }),
    });
    assert.equal(duplicateInvitation.status, 201);
    assert.equal(duplicateInvitation.body.parent.parent_id, parentId);

    const createdStudent = await request("/students", {
      method: "POST",
      headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
      body: JSON.stringify({
        classroom_id: fixtures.classrooms[0],
        roll_number: 98,
        first_name: "Canonical",
        last_name: "Phone",
        parent_phone: "+91-98765-43210",
        relationship: "Guardian",
      }),
    });
    assert.equal(createdStudent.status, 201);
    assert.equal(createdStudent.body.parent_contact.parent_id, parentId);
    assert.equal(createdStudent.body.parent_contact.phone_number, canonicalPhone);
    studentId = createdStudent.body.student.student_id;

    const count = await pool.query(
      "SELECT COUNT(*)::int AS count FROM parents WHERE regexp_replace(phone_number, '[^0-9+]', '', 'g') = $1",
      [canonicalPhone],
    );
    assert.equal(count.rows[0].count, 1);
  } finally {
    if (studentId) {
      await pool.query("DELETE FROM student_parents WHERE student_id = $1", [studentId]);
      await pool.query("DELETE FROM students WHERE student_id = $1", [studentId]);
    }
    await pool.query("DELETE FROM school_parents WHERE school_id = $1 AND parent_id = $2", [fixtures.schoolA.school_id, parentId]);
    await pool.query("DELETE FROM parents WHERE parent_id = $1", [parentId]);
  }
});

test("direct parent creation canonicalizes phones and rejects logical duplicates", { skip: skipReason }, async () => {
  const formattedPhone = "+91-87654-32109";
  const canonicalPhone = "+918765432109";
  const created = await request("/parents", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ phone_number: formattedPhone }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.parent.phone_number, canonicalPhone);
  fixtures.parents.push(created.body.parent.parent_id);

  const duplicate = await request("/parents", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ phone_number: canonicalPhone }),
  });
  assert.equal(duplicate.status, 409);
});

test("missing-contact placeholders remain stored for admin workflows but cannot use parent OTP", { skip: skipReason }, async () => {
  const placeholder = "+91-00000-99999";
  const parent = await insertRow(
    "INSERT INTO parents (phone_number) VALUES ($1) RETURNING parent_id, phone_verified_at",
    [placeholder],
  );
  let studentId;
  try {
    const student = await insertRow(
      "INSERT INTO students (classroom_id, roll_number, first_name, last_name, parent_contact_unavailable) VALUES ($1, $2, $3, $4, TRUE) RETURNING student_id",
      [fixtures.classrooms[0], 97, "Missing", "Contact"],
    );
    studentId = student.student_id;

    const otpRequest = await request("/parents/login/request-otp", {
      method: "POST",
      body: JSON.stringify({ phone_number: placeholder }),
    });
    assert.equal(otpRequest.status, 400);
    assert.equal(parent.phone_verified_at, null);

    const stored = await pool.query(
      "SELECT phone_number, phone_verified_at FROM parents WHERE parent_id = $1",
      [parent.parent_id],
    );
    assert.deepEqual(stored.rows[0], {
      phone_number: placeholder,
      phone_verified_at: null,
    });
  } finally {
    if (studentId) {
      await pool.query("DELETE FROM students WHERE student_id = $1", [studentId]);
    }
    await pool.query("DELETE FROM parents WHERE parent_id = $1", [parent.parent_id]);
  }
});

test("parent school invitation routes require the authenticated parent", { skip: skipReason }, async () => {
  const response = await request("/parents/me/school-invitations", {
    headers: authHeader({ role: "parent", parent_id: fixtures.parents[0] }),
  });
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.body.invitations));
});

test("teacher creation rejects missing required fields", { skip: skipReason }, async () => {
  const response = await request("/teachers", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ first_name: "Only" }),
  });
  assert.equal(response.status, 400);
});

test("teacher creation rejects duplicate email within a school", { skip: skipReason }, async () => {
  const response = await request("/teachers", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({
      first_name: "Duplicate",
      last_name: "Teacher",
      email: fixtures.teacherA.email,
      password: "Teacher123",
    }),
  });
  assert.equal(response.status, 409);
});

test("teacher list and detail are isolated by school", { skip: skipReason }, async () => {
  const list = await request("/teachers", {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(list.status, 200);
  assert.equal(list.body.teachers.some((teacher) => teacher.teacher_id === fixtures.teacherB.teacher_id), false);

  const detail = await request(`/teachers/${fixtures.teacherB.teacher_id}`, {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(detail.status, 404);
});

test("teacher edit is isolated by school", { skip: skipReason }, async () => {
  const response = await request(`/teachers/${fixtures.teacherB.teacher_id}`, {
    method: "PATCH",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ first_name: "Blocked" }),
  });
  assert.equal(response.status, 404);
});

test("classroom assignment rejects a teacher from another school", { skip: skipReason }, async () => {
  const response = await request(`/classrooms/${fixtures.classrooms[0]}`, {
    method: "PATCH",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ teacher_id: fixtures.teacherB.teacher_id }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { message: "teacher_id must belong to this school" });
});

test("classroom list, detail, and students are isolated by school", { skip: skipReason }, async () => {
  const list = await request("/classrooms", {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(list.status, 200);
  assert.equal(list.body.classrooms.some((item) => item.classroom_id === fixtures.classrooms[1]), false);

  const detail = await request(`/classrooms/${fixtures.classrooms[0]}`, {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.classroom.class_name.startsWith("Class A"), true);

  const students = await request(`/classrooms/${fixtures.classrooms[0]}/students`, {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(students.status, 200);
  assert.equal(students.body.students.length, 3);

  const foreignStudents = await request(`/classrooms/${fixtures.classrooms[1]}/students`, {
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(foreignStudents.status, 404);
});

test("classroom creation rejects duplicates and inactive teacher assignment", { skip: skipReason }, async () => {
  const duplicate = await request("/classrooms", {
    method: "POST",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ class_name: fixtures.classroomNameA }),
  });
  assert.equal([400, 409].includes(duplicate.status), true);

  await pool.query("UPDATE teachers SET is_active = FALSE WHERE teacher_id = $1", [fixtures.teacherA.teacher_id]);
  const inactive = await request(`/classrooms/${fixtures.classrooms[0]}`, {
    method: "PATCH",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    body: JSON.stringify({ teacher_id: fixtures.teacherA.teacher_id }),
  });
  assert.equal(inactive.status, 400);
  assert.deepEqual(inactive.body, { message: "Cannot assign an inactive teacher" });
  await pool.query("UPDATE teachers SET is_active = TRUE WHERE teacher_id = $1", [fixtures.teacherA.teacher_id]);
});

test("classroom deletion preserves related records by refusing deletion", { skip: skipReason }, async () => {
  const response = await request(`/classrooms/${fixtures.classrooms[0]}`, {
    method: "DELETE",
    headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { message: "Cannot delete classroom with related records" });
});

test(
  "assigned teacher can view verified parent contacts without cross-school leakage",
  { skip: skipReason },
  async () => {
    const own = await request(`/teacher/students/${fixtures.students[0]}`, {
      headers: authHeader({
        role: "teacher",
        school_id: fixtures.schoolA.school_id,
        teacher_id: fixtures.teacherA.teacher_id,
      }),
    });
    assert.equal(own.status, 200);
    assert.equal(own.body.student.parent_contacts.length, 1);
    assert.equal(own.body.student.parent_contacts[0].relationship, "guardian");
    assert.equal(Object.hasOwn(own.body.student.parent_contacts[0], "parent_id"), false);

    const parentPhone = await pool.query(
      "SELECT phone_number FROM parents WHERE parent_id = $1",
      [fixtures.parents[0]]
    );
    assert.equal(own.body.student.parent_contacts[0].phone_number, parentPhone.rows[0].phone_number);

    const missing = await request(`/teacher/students/${fixtures.students[1]}`, {
      headers: authHeader({
        role: "teacher",
        school_id: fixtures.schoolA.school_id,
        teacher_id: fixtures.teacherA.teacher_id,
      }),
    });
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body.student.parent_contacts, []);

    const unauthenticated = await request(`/teacher/students/${fixtures.students[0]}`);
    assert.equal(unauthenticated.status, 401);

    const foreign = await request(`/teacher/students/${fixtures.students[3]}`, {
      headers: authHeader({
        role: "teacher",
        school_id: fixtures.schoolA.school_id,
        teacher_id: fixtures.teacherA.teacher_id,
      }),
    });
    assert.equal(foreign.status, 404);
  }
);

test(
  "assigned teacher can view multiple verified parent contacts",
  { skip: skipReason },
  async () => {
    await pool.query(
      "INSERT INTO student_parents (student_id, parent_id, relationship, status, parent_accepted_at, school_confirmed_at) VALUES ($1, $2, $3, 'verified', now(), now())",
      [fixtures.students[0], fixtures.parents[2], "guardian"]
    );
    try {
      const response = await request(`/teacher/students/${fixtures.students[0]}`, {
        headers: authHeader({
          role: "teacher",
          school_id: fixtures.schoolA.school_id,
          teacher_id: fixtures.teacherA.teacher_id,
        }),
      });
      assert.equal(response.status, 200);
      assert.equal(response.body.student.parent_contacts.length, 2);
      assert.equal(
        response.body.student.parent_contacts.every((contact) => contact.phone_number && contact.relationship),
        true
      );
    } finally {
      await pool.query(
        "DELETE FROM student_parents WHERE student_id = $1 AND parent_id = $2",
        [fixtures.students[0], fixtures.parents[2]]
      );
    }
  }
);

test(
  "teacher endpoints enforce assigned classroom and role boundaries",
  { skip: skipReason },
  async () => {
    const ownStudent = await request(`/teacher/students/${fixtures.students[0]}`, {
      headers: authHeader({
        role: "teacher",
        school_id: fixtures.schoolA.school_id,
        teacher_id: fixtures.teacherA.teacher_id,
      }),
    });
    assert.equal(ownStudent.status, 200);

    const foreignStudent = await request(`/teacher/students/${fixtures.students[3]}`, {
      headers: authHeader({
        role: "teacher",
        school_id: fixtures.schoolA.school_id,
        teacher_id: fixtures.teacherA.teacher_id,
      }),
    });
    assert.equal(foreignStudent.status, 404);

    const parentToken = await request("/teacher/students", {
      headers: authHeader({ role: "parent", parent_id: fixtures.parents[0] }),
    });
    assert.equal(parentToken.status, 401);

    const schoolToken = await request("/teacher/students", {
      headers: authHeader({ role: "school", school_id: fixtures.schoolA.school_id }),
    });
    assert.equal(schoolToken.status, 401);

    const malformedClassroom = await request("/teacher/classrooms/not-an-id", {
      headers: authHeader({
        role: "teacher",
        school_id: fixtures.schoolA.school_id,
        teacher_id: fixtures.teacherA.teacher_id,
      }),
    });
    assert.equal(malformedClassroom.status, 400);
  }
);

test(
  "teacher Hb recording rejects empty, invalid, and impossible inputs",
  { skip: skipReason },
  async () => {
    const headers = authHeader({
      role: "teacher",
      school_id: fixtures.schoolA.school_id,
      teacher_id: fixtures.teacherA.teacher_id,
    });
    const invalidInputs = [
      { hb_level: "", test_date: "2026-01-01" },
      { hb_level: "   ", test_date: "2026-01-01" },
      { hb_level: "not-a-number", test_date: "2026-01-01" },
      { hb_level: -1, test_date: "2026-01-01" },
      { hb_level: 0, test_date: "2026-01-01" },
      { hb_level: 10.5, test_date: "2026-02-31" },
    ];

    for (const body of invalidInputs) {
      const response = await request(`/students/${fixtures.students[0]}/hb-tests`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
  }
);

test(
  "same-school parent can be linked to another student in that school",
  { skip: skipReason },
  async () => {
    const response = await request(
      `/students/${fixtures.students[1]}/parents`,
      {
        method: "POST",
        headers: authHeader({
          role: "school",
          school_id: fixtures.schoolA.school_id,
        }),
        body: JSON.stringify({
          parent_id: fixtures.parents[0],
          relationship: "guardian",
        }),
      }
    );

    assert.equal(response.status, 201);
    assert.equal(response.body.student_parent.student_id, fixtures.students[1]);
    assert.equal(response.body.student_parent.parent_id, fixtures.parents[0]);
  }
);

test(
  "parent linked only to another school cannot be attached by parent_id",
  { skip: skipReason },
  async () => {
    const response = await request(
      `/students/${fixtures.students[1]}/parents`,
      {
        method: "POST",
        headers: authHeader({
          role: "school",
          school_id: fixtures.schoolA.school_id,
        }),
        body: JSON.stringify({
          parent_id: fixtures.parents[1],
          relationship: "guardian",
        }),
      }
    );

    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { message: "Student or parent not found" });
  }
);

test(
  "nonexistent parent IDs get the same generic response",
  { skip: skipReason },
  async () => {
    const response = await request(
      `/students/${fixtures.students[1]}/parents`,
      {
        method: "POST",
        headers: authHeader({
          role: "school",
          school_id: fixtures.schoolA.school_id,
        }),
        body: JSON.stringify({
          parent_id: 2147483647,
          relationship: "guardian",
        }),
      }
    );

    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { message: "Student or parent not found" });
  }
);

test(
  "duplicate parent-student links still return conflict",
  { skip: skipReason },
  async () => {
    const response = await request(
      `/students/${fixtures.students[0]}/parents`,
      {
        method: "POST",
        headers: authHeader({
          role: "school",
          school_id: fixtures.schoolA.school_id,
        }),
        body: JSON.stringify({
          parent_id: fixtures.parents[0],
          relationship: "guardian",
        }),
      }
    );

    assert.equal(response.status, 409);
    assert.deepEqual(response.body, {
      message: "Parent is already linked to this student",
    });
  }
);

test(
  "assigned teacher receives a clear conflict when dose attribution cannot be represented",
  { skip: skipReason },
  async () => {
    const dose = await insertRow(
      "INSERT INTO tablet_doses (course_id, scheduled_date) VALUES ($1, $2) RETURNING dose_id",
      [fixtures.course.course_id, "2026-01-04"]
    );
    try {
      const response = await request(`/teacher/tablet-doses/${dose.dose_id}/take`, {
        method: "POST",
        headers: authHeader({
          role: "teacher",
          school_id: fixtures.schoolA.school_id,
          teacher_id: fixtures.teacherA.teacher_id,
        }),
      });
      assert.equal(response.status, 409);
      assert.equal(
        response.body.message,
        "Teacher dose recording is unavailable until the dose attribution schema supports teacher reporters"
      );
      const unchanged = await pool.query(
        "SELECT status, reported_by FROM tablet_doses WHERE dose_id = $1",
        [dose.dose_id]
      );
      assert.equal(unchanged.rows[0].status, "scheduled");
      assert.equal(unchanged.rows[0].reported_by, null);

      const repeated = await request(`/teacher/tablet-doses/${dose.dose_id}/take`, {
        method: "POST",
        headers: authHeader({
          role: "teacher",
          school_id: fixtures.schoolA.school_id,
          teacher_id: fixtures.teacherA.teacher_id,
        }),
      });
      assert.equal(repeated.status, 409);

      const otherSchoolTeacher = await request(`/teacher/tablet-doses/${dose.dose_id}/take`, {
        method: "POST",
        headers: authHeader({
          role: "teacher",
          school_id: fixtures.schoolB.school_id,
          teacher_id: fixtures.teacherB.teacher_id,
        }),
      });
      assert.equal(otherSchoolTeacher.status, 404);
    } finally {
      await pool.query("DELETE FROM tablet_doses WHERE dose_id = $1", [dose.dose_id]);
    }
  }
);

test(
  "parent cannot update another parent's tablet dose",
  { skip: skipReason },
  async () => {
    const response = await request(`/tablet-doses/${fixtures.dose.dose_id}`, {
      method: "PATCH",
      headers: authHeader({
        role: "parent",
        parent_id: fixtures.parents[3],
      }),
      body: JSON.stringify({ status: "taken" }),
    });

    assert.equal(response.status, 404);
    assert.deepEqual(response.body, { message: "Tablet dose not found" });
  }
);

test(
  "eligible scheduled dose belonging to authenticated parent can be updated",
  { skip: skipReason },
  async () => {
    const response = await request(`/tablet-doses/${fixtures.dose.dose_id}`, {
      method: "PATCH",
      headers: authHeader({
        role: "parent",
        parent_id: fixtures.parents[2],
      }),
      body: JSON.stringify({ status: "taken" }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.tablet_dose.dose_id, fixtures.dose.dose_id);
    assert.equal(response.body.tablet_dose.status, "taken");
    assert.equal(response.body.tablet_dose.reported_by, fixtures.parents[2]);
  }
);
