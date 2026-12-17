"use strict";

const path = require("path");

// Production seeding intentionally reads the root Neon environment file rather
// than the API's local .env file. This prevents an accidental local/production
// mix-up when the script is run from anemia-tracker-api.
require("dotenv").config({
  path: path.resolve(__dirname, "../../.env.local"),
});

const bcrypt = require("bcrypt");
const { Pool } = require("pg");

const DEMO_PASSWORD = "Demo@12345";
const EXPECTED_DATABASE = "neondb";
const EXPECTED_DIRECT_HOST = "ep-delicate-unit-aop7o1qn.c-2.ap-southeast-1.aws.neon.tech";
const EXPECTED_POOLED_HOST = "ep-delicate-unit-aop7o1qn-pooler.c-2.ap-southeast-1.aws.neon.tech";
const STUDENTS_PER_CLASSROOM = 10;
const TEST_DATES = ["2026-08-15", "2026-10-15"];

const schoolDefinitions = [
  {
    key: "shree-kanya-ahmedabad",
    name: "Shree Kanya Prathmik Shala – Ahmedabad",
    email: "admin.shree-kanya-ahmedabad@example.com",
    teachers: [
      { firstName: "Riddhi", lastName: "Patel", active: true },
      { firstName: "Hetal", lastName: "Shah", active: true },
      { firstName: "Kinjal", lastName: "Desai", active: true },
      { firstName: "Falguni", lastName: "Mehta", active: false },
    ],
  },
  {
    key: "government-girls-gandhinagar",
    name: "Government Girls School – Gandhinagar",
    email: "admin.government-girls-gandhinagar@example.com",
    teachers: [
      { firstName: "Bhakti", lastName: "Trivedi", active: true },
      { firstName: "Pooja", lastName: "Joshi", active: true },
      { firstName: "Jinal", lastName: "Vyas", active: true },
      { firstName: "Krupa", lastName: "Dave", active: false },
    ],
  },
  {
    key: "shree-saraswati-mehsana",
    name: "Shree Saraswati Kanya Vidyalaya – Mehsana",
    email: "admin.shree-saraswati-mehsana@example.com",
    teachers: [
      { firstName: "Niyati", lastName: "Bhatt", active: true },
      { firstName: "Mitali", lastName: "Modi", active: true },
      { firstName: "Dhara", lastName: "Parmar", active: true },
      { firstName: "Rupal", lastName: "Solanki", active: false },
    ],
  },
];

const classroomDefinitions = [
  { grade: "Class 8", section: "A" },
  { grade: "Class 8", section: "B" },
  { grade: "Class 9", section: "A" },
  { grade: "Class 9", section: "B" },
];

// Thirty culturally appropriate feminine first names combined with four
// Gujarati surnames produce 120 unique full names deterministically.
const studentFirstNames = [
  "Aarohi",
  "Aashvi",
  "Aditi",
  "Aishani",
  "Akshara",
  "Amisha",
  "Ananya",
  "Anika",
  "Anvi",
  "Arpita",
  "Avni",
  "Bhavika",
  "Charvi",
  "Dhwani",
  "Diya",
  "Esha",
  "Falguni",
  "Hiral",
  "Isha",
  "Jinal",
  "Kavya",
  "Khushi",
  "Krisha",
  "Mahi",
  "Maitri",
  "Nandini",
  "Niyati",
  "Riya",
  "Riddhi",
  "Vaani",
];

const studentSurnames = ["Patel", "Shah", "Desai", "Mehta"];

function studentName(globalStudentIndex) {
  const zeroBasedIndex = globalStudentIndex - 1;
  return {
    firstName: studentFirstNames[zeroBasedIndex % studentFirstNames.length],
    lastName: studentSurnames[Math.floor(zeroBasedIndex / studentFirstNames.length)],
  };
}

function fixedTimestamp(date, hour = "09:00:00") {
  return `${date} ${hour}`;
}

function demoPhoneNumber(globalStudentIndex, contactUnavailable) {
  if (contactUnavailable) {
    // Deliberately invalid placeholder: the application cannot send OTP to a
    // missing contact, while the row remains available for admin workflows.
    return `+91-00000-${String(globalStudentIndex).padStart(5, "0")}`;
  }

  // A deterministic synthetic Indian-format test number. It is not intended
  // to represent a real person or receive production messages.
  return `+9170000${String(10000 + globalStudentIndex).slice(-5)}`;
}

function teacherEmail(schoolKey, teacherIndex) {
  return `teacher.${schoolKey}.${String(teacherIndex + 1).padStart(2, "0")}@example.com`;
}

function hbPattern(globalStudentIndex) {
  switch (globalStudentIndex % 10) {
    case 0:
      return { first: 7.4, second: 9.0, trend: "improving" };
    case 1:
      return { first: 9.2, second: 10.8, trend: "improving" };
    case 2:
      return { first: 10.8, second: 12.1, trend: "improving" };
    case 3:
      return { first: 12.8, second: 12.8, trend: "unchanged" };
    case 4:
      return { first: 13.0, second: 11.4, trend: "declining" };
    case 5:
      return { first: 10.8, second: 9.6, trend: "declining" };
    case 6:
      return { first: 9.4, second: 7.8, trend: "declining" };
    case 7:
      return { first: 12.4, second: 12.5, trend: "unchanged" };
    case 8:
      return { first: 11.0, second: 11.0, trend: "unchanged" };
    default:
      return { first: 12.7, second: 9.8, trend: "declining" };
  }
}

// These labels are used only for the seed report. The app stores hb_level and
// does not persist clinical category labels, so the labels are never written
// as invented schema values.
function hbCategory(hbLevel) {
  if (hbLevel >= 12) return "normal";
  if (hbLevel >= 10) return "mild";
  if (hbLevel >= 8) return "moderate";
  return "severe";
}

function coursePlan(courseIndex) {
  const kind = ["completed", "active", "upcoming", "paused"][courseIndex % 4];
  if (kind === "completed") {
    return {
      kind,
      startDate: "2026-07-01",
      endDate: "2026-07-28",
      doses: [
        { date: "2026-07-03", status: "taken" },
        { date: "2026-07-10", status: "scheduled" },
        { date: "2026-07-17", status: "scheduled" },
      ],
    };
  }

  if (kind === "active") {
    return {
      kind,
      startDate: "2026-10-01",
      endDate: "2026-11-30",
      doses: [
        { date: "2026-10-20", status: "taken" },
        { date: "2026-11-03", status: "scheduled" },
        { date: "2026-11-12", status: "scheduled" },
      ],
    };
  }

  if (kind === "upcoming") {
    return {
      kind,
      startDate: "2026-12-01",
      endDate: "2026-12-28",
      doses: [
        { date: "2026-12-03", status: "scheduled" },
        { date: "2026-12-10", status: "scheduled" },
        { date: "2026-12-17", status: "scheduled" },
      ],
    };
  }

  // The current schema has no course status column. This date-valid course is
  // retained as a documented paused scenario for the seed plan, but the API
  // will classify it as active until a future schema supports pause state.
  return {
    kind,
    startDate: "2026-09-15",
    endDate: "2026-12-31",
    doses: [
      { date: "2026-10-05", status: "scheduled" },
      { date: "2026-10-12", status: "scheduled" },
      { date: "2026-10-19", status: "scheduled" },
    ],
  };
}

function ensureProductionTarget() {
  if (process.env.SEED_DEMO_DATA_CONFIRM !== "REMOTE") {
    throw new Error(
      "Refusing to seed. Run with SEED_DEMO_DATA_CONFIRM=REMOTE after reviewing the target.",
    );
  }

  const rawUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!rawUrl) throw new Error("DATABASE_URL_UNPOOLED is required.");

  const databaseUrl = new URL(rawUrl);
  const allowedHosts = new Set([EXPECTED_DIRECT_HOST, EXPECTED_POOLED_HOST]);
  if (!allowedHosts.has(databaseUrl.hostname)) {
    throw new Error(`Refusing unexpected database host: ${databaseUrl.hostname}`);
  }
  if (databaseUrl.pathname.slice(1) !== EXPECTED_DATABASE) {
    throw new Error(`Refusing unexpected database name: ${databaseUrl.pathname}`);
  }

  return rawUrl;
}

async function upsertSchool(client, school, passwordHash) {
  const result = await client.query(
    `INSERT INTO schools (school_name, email, password_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE
       SET school_name = EXCLUDED.school_name,
           password_hash = EXCLUDED.password_hash
     RETURNING school_id`,
    [school.name, school.email, passwordHash],
  );
  return result.rows[0].school_id;
}

async function upsertTeacher(client, schoolId, schoolKey, teacher, teacherIndex, passwordHash) {
  const email = teacherEmail(schoolKey, teacherIndex);
  const result = await client.query(
    `INSERT INTO teachers (school_id, first_name, last_name, email, password_hash, is_active)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (school_id, email) DO UPDATE
       SET first_name = EXCLUDED.first_name,
           last_name = EXCLUDED.last_name,
           password_hash = EXCLUDED.password_hash,
           is_active = EXCLUDED.is_active
     RETURNING teacher_id`,
    [schoolId, teacher.firstName, teacher.lastName, email, passwordHash, teacher.active],
  );
  return {
    teacherId: result.rows[0].teacher_id,
    email,
    employeeId: `DEMO-${schoolKey.toUpperCase()}-T${String(teacherIndex + 1).padStart(2, "0")}`,
    ...teacher,
  };
}

async function upsertClassroom(client, schoolId, teacherId, definition) {
  const className = `${definition.grade} - ${definition.section}`;
  const result = await client.query(
    `INSERT INTO classrooms (school_id, teacher_id, class_name, grade_name, section_name)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (school_id, class_name) DO UPDATE
       SET teacher_id = EXCLUDED.teacher_id,
           grade_name = EXCLUDED.grade_name,
           section_name = EXCLUDED.section_name
     RETURNING classroom_id`,
    [schoolId, teacherId, className, definition.grade, definition.section],
  );
  return result.rows[0].classroom_id;
}

async function upsertParent(client, phoneNumber, verified) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended(regexp_replace($1::text, '[^0-9+]', '', 'g'), 0))",
    [phoneNumber],
  );
  const existing = await client.query(
    "SELECT parent_id FROM parents WHERE regexp_replace(phone_number, '[^0-9+]', '', 'g') = regexp_replace($1::text, '[^0-9+]', '', 'g') FOR UPDATE",
    [phoneNumber],
  );
  if (existing.rows.length > 0) {
    const updated = await client.query(
      "UPDATE parents SET phone_number = $1, phone_verified_at = COALESCE(phone_verified_at, $2), status = 'active' WHERE parent_id = $3 RETURNING parent_id",
      [phoneNumber, verified ? fixedTimestamp("2026-10-20", "10:00:00") : null, existing.rows[0].parent_id],
    );
    return updated.rows[0].parent_id;
  }

  const result = await client.query(
    `INSERT INTO parents (phone_number, phone_verified_at, status)
     VALUES ($1, $2, 'active')
     ON CONFLICT (phone_number) DO UPDATE
       SET phone_verified_at = EXCLUDED.phone_verified_at,
           status = 'active'
     RETURNING parent_id`,
    [phoneNumber, verified ? fixedTimestamp("2026-10-20", "10:00:00") : null],
  );
  return result.rows[0].parent_id;
}

async function upsertStudent(
  client,
  classroomId,
  rollNumber,
  firstName,
  lastName,
  isFlagged,
  parentContactUnavailable,
) {
  const result = await client.query(
    `INSERT INTO students
       (classroom_id, roll_number, first_name, last_name, is_flagged, parent_contact_unavailable)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (classroom_id, roll_number) DO UPDATE
       SET first_name = EXCLUDED.first_name,
           last_name = EXCLUDED.last_name,
           is_flagged = EXCLUDED.is_flagged,
           parent_contact_unavailable = EXCLUDED.parent_contact_unavailable
     RETURNING student_id`,
    [classroomId, rollNumber, firstName, lastName, isFlagged, parentContactUnavailable],
  );
  return result.rows[0].student_id;
}

async function linkParent(client, schoolId, studentId, parentId, verified, relationship) {
  const invitedAt = fixedTimestamp("2026-10-01", "09:00:00");
  const acceptedAt = verified ? fixedTimestamp("2026-10-05", "09:00:00") : null;
  const schoolParentStatus = verified ? "active" : "pending";
  const studentParentStatus = verified ? "verified" : "pending";

  await client.query(
    `INSERT INTO school_parents
       (school_id, parent_id, status, invited_at, accepted_at, revoked_at)
     VALUES ($1, $2, $3, $4, $5, NULL)
     ON CONFLICT (school_id, parent_id) DO UPDATE
       SET status = EXCLUDED.status,
           invited_at = EXCLUDED.invited_at,
           accepted_at = EXCLUDED.accepted_at,
           revoked_at = NULL`,
    [schoolId, parentId, schoolParentStatus, invitedAt, acceptedAt],
  );

  await client.query(
    `INSERT INTO student_parents
       (student_id, parent_id, relationship, status, parent_accepted_at, school_confirmed_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (student_id, parent_id) DO UPDATE
       SET relationship = EXCLUDED.relationship,
           status = EXCLUDED.status,
           parent_accepted_at = EXCLUDED.parent_accepted_at,
           school_confirmed_at = EXCLUDED.school_confirmed_at`,
    [studentId, parentId, relationship, studentParentStatus, acceptedAt, acceptedAt],
  );
}

async function upsertHbTest(client, studentId, teacherId, testDate, hbLevel) {
  const existing = await client.query(
    `SELECT test_id
     FROM hb_tests
     WHERE student_id = $1 AND test_date = $2
     ORDER BY test_id
     LIMIT 1`,
    [studentId, testDate],
  );

  if (existing.rows.length > 0) {
    const result = await client.query(
      `UPDATE hb_tests
       SET hb_level = $1, recorded_by = $2
       WHERE test_id = $3
       RETURNING test_id`,
      [hbLevel, teacherId, existing.rows[0].test_id],
    );
    return result.rows[0].test_id;
  }

  const result = await client.query(
    `INSERT INTO hb_tests (student_id, test_date, hb_level, recorded_by)
     VALUES ($1, $2, $3, $4)
     RETURNING test_id`,
    [studentId, testDate, hbLevel, teacherId],
  );
  return result.rows[0].test_id;
}

async function upsertTabletCourse(client, studentId, testId, startDate, endDate) {
  const result = await client.query(
    `INSERT INTO tablet_courses (student_id, test_id, start_date, end_date)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (student_id, test_id) DO UPDATE
       SET start_date = EXCLUDED.start_date,
           end_date = EXCLUDED.end_date
     RETURNING course_id`,
    [studentId, testId, startDate, endDate],
  );
  return result.rows[0].course_id;
}

async function upsertTabletDose(client, courseId, scheduledDate, status, parentId) {
  const isTaken = status === "taken";
  await client.query(
    `INSERT INTO tablet_doses
       (course_id, scheduled_date, status, taken_at, reported_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (course_id, scheduled_date) DO UPDATE
       SET status = EXCLUDED.status,
           taken_at = EXCLUDED.taken_at,
           reported_by = EXCLUDED.reported_by`,
    [
      courseId,
      scheduledDate,
      status,
      isTaken ? fixedTimestamp("2026-10-25", "10:00:00") : null,
      isTaken ? parentId : null,
    ],
  );
}

async function countRows(client, query, values) {
  const result = await client.query(query, values);
  return Number(result.rows[0].count);
}

async function verifySeed(client, references) {
  const schoolIds = references.schools.map((school) => school.schoolId);
  const teacherIds = references.teachers.map((teacher) => teacher.teacherId);
  const classroomIds = references.classrooms.map((classroom) => classroom.classroomId);
  const studentIds = references.students.map((student) => student.studentId);
  const parentIds = references.parents.map((parent) => parent.parentId);
  const courseIds = references.courses.map((course) => course.courseId);

  const counts = {
    schools: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM schools WHERE school_id = ANY($1::int[])",
      [schoolIds],
    ),
    teachers: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM teachers WHERE teacher_id = ANY($1::int[])",
      [teacherIds],
    ),
    classrooms: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM classrooms WHERE classroom_id = ANY($1::int[])",
      [classroomIds],
    ),
    students: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM students WHERE student_id = ANY($1::int[])",
      [studentIds],
    ),
    parents: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM parents WHERE parent_id = ANY($1::int[])",
      [parentIds],
    ),
    schoolParentLinks: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM school_parents WHERE school_id = ANY($1::int[]) AND parent_id = ANY($2::int[])",
      [schoolIds, parentIds],
    ),
    studentParentLinks: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM student_parents WHERE student_id = ANY($1::int[]) AND parent_id = ANY($2::int[])",
      [studentIds, parentIds],
    ),
    hbTests: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM hb_tests WHERE student_id = ANY($1::int[])",
      [studentIds],
    ),
    tabletCourses: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM tablet_courses WHERE course_id = ANY($1::int[])",
      [courseIds],
    ),
    tabletDoses: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM tablet_doses WHERE course_id = ANY($1::int[])",
      [courseIds],
    ),
  };

  const relationshipChecks = {
    classroomTeachers: await countRows(
      client,
      `SELECT COUNT(*)::int AS count
       FROM classrooms c
       INNER JOIN teachers t ON t.teacher_id = c.teacher_id AND t.school_id = c.school_id
       WHERE c.classroom_id = ANY($1::int[]) AND t.is_active = TRUE`,
      [classroomIds],
    ),
    hbRecordedByAssignedTeacher: await countRows(
      client,
      `SELECT COUNT(*)::int AS count
       FROM hb_tests h
       INNER JOIN students s ON s.student_id = h.student_id
       INNER JOIN classrooms c ON c.classroom_id = s.classroom_id
       WHERE h.student_id = ANY($1::int[])
         AND h.recorded_by = c.teacher_id`,
      [studentIds],
    ),
    missingParentContacts: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM students WHERE student_id = ANY($1::int[]) AND parent_contact_unavailable = TRUE",
      [studentIds],
    ),
    flaggedStudents: await countRows(
      client,
      "SELECT COUNT(*)::int AS count FROM students WHERE student_id = ANY($1::int[]) AND is_flagged = TRUE",
      [studentIds],
    ),
  };

  const hbDistribution = await client.query(
    `SELECT
       CASE
         WHEN hb_level >= 12 THEN 'normal'
         WHEN hb_level >= 10 THEN 'mild'
         WHEN hb_level >= 8 THEN 'moderate'
         ELSE 'severe'
       END AS category,
       COUNT(*)::int AS count
     FROM hb_tests
     WHERE student_id = ANY($1::int[])
     GROUP BY 1
     ORDER BY 1`,
    [studentIds],
  );

  const trendDistribution = await client.query(
    `SELECT
       CASE
         WHEN first_test.hb_level < second_test.hb_level THEN 'improving'
         WHEN first_test.hb_level > second_test.hb_level THEN 'declining'
         ELSE 'unchanged'
       END AS trend,
       COUNT(*)::int AS count
     FROM hb_tests first_test
     INNER JOIN hb_tests second_test ON second_test.student_id = first_test.student_id
       AND first_test.test_date = $2::date
       AND second_test.test_date = $3::date
     WHERE first_test.student_id = ANY($1::int[])
     GROUP BY 1
     ORDER BY 1`,
    [studentIds, TEST_DATES[0], TEST_DATES[1]],
  );

  const parentStatusDistribution = await client.query(
    `SELECT sp.status, COUNT(*)::int AS count
     FROM school_parents sp
     WHERE sp.school_id = ANY($1::int[]) AND sp.parent_id = ANY($2::int[])
     GROUP BY sp.status ORDER BY sp.status`,
    [schoolIds, parentIds],
  );

  const doseDistribution = await client.query(
    `SELECT
       CASE
         WHEN status = 'taken' THEN 'taken'
         WHEN scheduled_date < CURRENT_DATE THEN 'missed_or_overdue'
         ELSE 'pending_or_upcoming'
       END AS category,
       COUNT(*)::int AS count
     FROM tablet_doses
     WHERE course_id = ANY($1::int[])
     GROUP BY 1 ORDER BY 1`,
    [courseIds],
  );

  const teacherStatusDistribution = await client.query(
    `SELECT is_active, COUNT(*)::int AS count
     FROM teachers WHERE teacher_id = ANY($1::int[])
     GROUP BY is_active ORDER BY is_active DESC`,
    [teacherIds],
  );

  const expected = {
    schools: 3,
    teachers: 12,
    classrooms: 12,
    students: 120,
    parents: 120,
    schoolParentLinks: 120,
    studentParentLinks: 120,
    hbTests: 240,
    tabletCourses: 24,
    tabletDoses: 72,
  };

  for (const [key, value] of Object.entries(expected)) {
    if (counts[key] !== value) {
      throw new Error(`Verification failed for ${key}: expected ${value}, found ${counts[key]}`);
    }
  }

  if (relationshipChecks.classroomTeachers !== 12) {
    throw new Error("Verification failed: every classroom does not have an active teacher from its school.");
  }
  if (relationshipChecks.hbRecordedByAssignedTeacher !== 240) {
    throw new Error("Verification failed: Hb tests are not all recorded by the assigned classroom teacher.");
  }
  if (relationshipChecks.missingParentContacts !== 12) {
    throw new Error(`Verification failed for missing parent contacts: ${relationshipChecks.missingParentContacts}`);
  }

  return {
    counts,
    relationshipChecks,
    hbDistribution: hbDistribution.rows,
    trendDistribution: trendDistribution.rows,
    parentStatusDistribution: parentStatusDistribution.rows,
    doseDistribution: doseDistribution.rows,
    teacherStatusDistribution: teacherStatusDistribution.rows,
  };
}

async function seedGujaratiDemoData() {
  const connectionString = ensureProductionTarget();
  const pool = new Pool({ connectionString });
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const client = await pool.connect();

  const references = {
    schools: [],
    teachers: [],
    classrooms: [],
    students: [],
    parents: [],
    courses: [],
  };
  const credentials = [];
  const courseScheduleLabels = { completed: 0, active: 0, upcoming: 0, paused: 0 };
  const localHbCategories = { normal: 0, mild: 0, moderate: 0, severe: 0 };
  const localHbTrends = { improving: 0, declining: 0, unchanged: 0 };

  try {
    const identity = await client.query(
      "SELECT current_database() AS database_name, current_schema() AS schema_name",
    );
    if (
      identity.rows[0].database_name !== EXPECTED_DATABASE ||
      identity.rows[0].schema_name !== "public"
    ) {
      throw new Error(`Refusing unexpected database identity: ${JSON.stringify(identity.rows[0])}`);
    }

    await client.query("BEGIN");

    for (let schoolIndex = 0; schoolIndex < schoolDefinitions.length; schoolIndex += 1) {
      const schoolDefinition = schoolDefinitions[schoolIndex];
      const schoolId = await upsertSchool(client, schoolDefinition, passwordHash);
      references.schools.push({ schoolId, ...schoolDefinition });
      credentials.push({
        role: "school administrator",
        school: schoolDefinition.name,
        email: schoolDefinition.email,
        password: DEMO_PASSWORD,
      });

      const teachers = [];
      for (let teacherIndex = 0; teacherIndex < schoolDefinition.teachers.length; teacherIndex += 1) {
        const teacher = await upsertTeacher(
          client,
          schoolId,
          schoolDefinition.key,
          schoolDefinition.teachers[teacherIndex],
          teacherIndex,
          passwordHash,
        );
        teachers.push(teacher);
        references.teachers.push({ schoolId, ...teacher });
        credentials.push({
          role: "teacher",
          school: schoolDefinition.name,
          name: `${teacher.firstName} ${teacher.lastName}`,
          employeeId: teacher.employeeId,
          email: teacher.email,
          password: teacher.active ? DEMO_PASSWORD : "inactive account",
          isActive: teacher.active,
        });
      }

      for (let classroomIndex = 0; classroomIndex < classroomDefinitions.length; classroomIndex += 1) {
        // The fourth teacher is retained as an inactive account. The first
        // active teacher covers Class 9-B so every classroom remains usable.
        const assignedTeacher =
          classroomIndex === 3 ? teachers[0] : teachers[classroomIndex];
        const classroomId = await upsertClassroom(
          client,
          schoolId,
          assignedTeacher.teacherId,
          classroomDefinitions[classroomIndex],
        );
        references.classrooms.push({
          classroomId,
          schoolId,
          className: `${classroomDefinitions[classroomIndex].grade} - ${classroomDefinitions[classroomIndex].section}`,
          teacherId: assignedTeacher.teacherId,
        });

        for (let rollNumber = 1; rollNumber <= STUDENTS_PER_CLASSROOM; rollNumber += 1) {
          const globalStudentIndex =
            schoolIndex * 40 + classroomIndex * STUDENTS_PER_CLASSROOM + rollNumber;
          const name = studentName(globalStudentIndex);
          const hb = hbPattern(globalStudentIndex);
          const parentContactUnavailable = rollNumber === 10;
          const isFlagged = hb.second < 10 || globalStudentIndex % 17 === 0;
          const studentId = await upsertStudent(
            client,
            classroomId,
            rollNumber,
            name.firstName,
            name.lastName,
            isFlagged,
            parentContactUnavailable,
          );
          references.students.push({
            studentId,
            schoolId,
            classroomId,
            teacherId: assignedTeacher.teacherId,
            globalStudentIndex,
            rollNumber,
            ...name,
          });

          // Missing-contact students remain pending, while the rest have a
          // deterministic mix of verified and unverified parent records.
          const parentVerified = !parentContactUnavailable && globalStudentIndex % 4 !== 0;
          const phoneNumber = demoPhoneNumber(globalStudentIndex, parentContactUnavailable);
          const parentId = await upsertParent(client, phoneNumber, parentVerified);
          references.parents.push({
            parentId,
            schoolId,
            studentId,
            globalStudentIndex,
            phoneNumber,
            verified: parentVerified,
          });

          const relationship =
            globalStudentIndex % 5 === 0
              ? "Guardian"
              : globalStudentIndex % 2 === 0
                ? "Father"
                : "Mother";
          await linkParent(
            client,
            schoolId,
            studentId,
            parentId,
            parentVerified,
            relationship,
          );

          const firstCategory = hbCategory(hb.first);
          const secondCategory = hbCategory(hb.second);
          localHbCategories[firstCategory] += 1;
          localHbCategories[secondCategory] += 1;
          localHbTrends[hb.trend] += 1;

          await upsertHbTest(
            client,
            studentId,
            assignedTeacher.teacherId,
            TEST_DATES[0],
            hb.first,
          );
          const secondTestId = await upsertHbTest(
            client,
            studentId,
            assignedTeacher.teacherId,
            TEST_DATES[1],
            hb.second,
          );

          // Two courses per classroom: roll 5 and roll 10.
          if (rollNumber === 5 || rollNumber === 10) {
            const courseIndex = references.courses.length;
            const plan = coursePlan(courseIndex);
            const courseId = await upsertTabletCourse(
              client,
              studentId,
              secondTestId,
              plan.startDate,
              plan.endDate,
            );
            references.courses.push({
              courseId,
              studentId,
              parentId,
              kind: plan.kind,
              schoolId,
            });
            courseScheduleLabels[plan.kind] += 1;

            for (const dose of plan.doses) {
              // Only verified parents have taken doses in the demo. Pending
              // and missing-contact parents retain scheduled doses.
              const effectiveStatus = dose.status === "taken" && parentVerified ? "taken" : "scheduled";
              await upsertTabletDose(
                client,
                courseId,
                dose.date,
                effectiveStatus,
                effectiveStatus === "taken" ? parentId : null,
              );
            }
          }
        }
      }
    }

    await client.query("COMMIT");
    const verification = await verifySeed(client, references);

    console.log(
      JSON.stringify(
        {
          target: {
            database: EXPECTED_DATABASE,
            branch: "production",
            host: EXPECTED_DIRECT_HOST,
          },
          credentials,
          counts: verification.counts,
          relationshipChecks: verification.relationshipChecks,
          hbCategoryDistribution: verification.hbDistribution,
          hbTrendDistribution: verification.trendDistribution,
          parentInvitationDistribution: verification.parentStatusDistribution,
          teacherStatusDistribution: verification.teacherStatusDistribution,
          doseDistribution: verification.doseDistribution,
          courseScheduleLabels,
          schemaLimitations: [
            "Gender, date of birth, admission number, enrollment date, employee ID, and parent names/emails are not columns in the existing schema; they were not invented or stored.",
            "The existing API has no course status column, so paused is a seed-plan label only and the API will classify those date-valid rows as active.",
            "The existing dose schema only permits scheduled/taken; pending is future scheduled, and missed/overdue is past scheduled as derived by the API.",
            "The 12 missing-contact parent rows use clearly synthetic +91-00000-xxxxx placeholders and are intentionally not OTP-loginable.",
          ],
        },
        null,
        2,
      ),
    );
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original error if rollback itself cannot be completed.
    }
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seedGujaratiDemoData().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
