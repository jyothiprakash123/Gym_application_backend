const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../src/config/db");
const userController = require("../src/controllers/userController");
const messageController = require("../src/controllers/messageController");
const memberPortalController = require("../src/controllers/memberPortalController");
const planController = require("../src/controllers/planController");

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test("FLW-01: updateProfile ignores role_id so users cannot escalate their own role", async (t) => {
  const executedSql = [];
  t.mock.method(pool, "query", async (sql) => {
    executedSql.push(sql);
    if (sql.includes("UPDATE users")) {
      return {
        rows: [
          {
            id: "user-1",
            full_name: "Trainer One",
            email: "trainer@gym.com",
            phone: "9876543210",
            role_id: "role-trainer",
            gym_id: "gym-1",
            branch_id: "branch-1",
          },
        ],
      };
    }
    return { rows: [{ id: "role-trainer", name: "trainer" }] };
  });

  const req = {
    user: { id: "user-1", role_name: "trainer" },
    body: {
      fullName: "Trainer One",
      role_id: "00000000-0000-0000-0000-000000000001",
    },
  };
  const res = createMockRes();
  await userController.updateProfile(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 200);
  const updateSql = executedSql.find((s) => s.includes("UPDATE users"));
  assert.ok(updateSql, "Expected UPDATE users query");
  assert.equal(updateSql.includes("role_id ="), false, "role_id must not be updated in updateProfile");
});

test("FLW-02: updateUser does not return password_hash or refresh_token", async (t) => {
  t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("SELECT u.id, u.role_id, u.gym_id")) {
      return {
        rows: [
          {
            id: "target-1",
            role_id: "role-trainer",
            gym_id: "gym-1",
            branch_id: "branch-1",
            role_name: "trainer",
          },
        ],
      };
    }
    if (sql.includes("UPDATE users")) {
      return {
        rows: [
          {
            id: "target-1",
            full_name: "Updated Name",
            email: "t@gym.com",
            phone: "9876543210",
            role_id: "role-trainer",
            gym_id: "gym-1",
            branch_id: "branch-1",
            is_active: true,
            can_create_gym: false,
          },
        ],
      };
    }
    return { rows: [] };
  });

  const req = {
    params: { id: "target-1" },
    user: { id: "admin-1", role_name: "super-admin", gym_id: "gym-1" },
    body: { fullName: "Updated Name" },
  };
  const res = createMockRes();
  await userController.updateUser(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 200);
  assert.equal("password_hash" in res.body.data.user, false);
  assert.equal("refresh_token" in res.body.data.user, false);
});

test("FLW-02: deleteUser blocks deleting users from another gym and system-admin accounts", async (t) => {
  t.mock.method(pool, "query", async () => ({
    rows: [
      {
        id: "target-2",
        gym_id: "gym-other",
        branch_id: "branch-other",
        role_name: "trainer",
      },
    ],
  }));

  const req = {
    params: { id: "target-2" },
    user: { id: "admin-1", role_name: "super-admin", gym_id: "gym-1" },
  };
  const res = createMockRes();
  await userController.deleteUser(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 403);
  assert.match(res.body.message, /different gym/i);
});

test("FLW-33: deleteMessage enforces gym_id tenant isolation for non-system-admin", async (t) => {
  t.mock.method(pool, "query", async () => ({
    rows: [{ id: "msg-1", gym_id: "gym-other" }],
  }));

  const req = {
    params: { id: "msg-1" },
    user: { id: "admin-1", role_name: "super-admin", gym_id: "gym-1" },
  };
  const res = createMockRes();
  await messageController.deleteMessage(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 403);
  assert.match(res.body.message, /different gym/i);
});

test("FLW-34: getMemberOverview queries freeze_start/freeze_end and check_in/check_out/check_in_method", async (t) => {
  const queries = [];
  t.mock.method(pool, "query", async (sql) => {
    queries.push(sql);
    return { rows: [] };
  });

  const req = {
    member: { id: "mem-1", full_name: "Alex" },
  };
  const res = createMockRes();
  await memberPortalController.getMemberOverview(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 200);
  const memSql = queries[0];
  const attSql = queries[2];
  assert.ok(memSql.includes("mm.freeze_start AS hold_start_date"));
  assert.ok(memSql.includes("mm.freeze_end AS hold_end_date"));
  assert.ok(attSql.includes("a.check_in AS check_in_time"));
  assert.ok(attSql.includes("a.check_out AS check_out_time"));
  assert.ok(attSql.includes("a.check_in_method AS method"));
});

test("RBAC: planController.getPlans allows trainer and accountant roles", async (t) => {
  t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("COUNT(*)")) return { rows: [{ count: "0" }] };
    return { rows: [] };
  });

  for (const roleName of ["trainer", "accountant"]) {
    const req = {
      user: { id: "u-1", role_name: roleName, gym_id: "gym-1" },
      tenant: { gymId: "gym-1", isSystemAdmin: false },
      query: { page: "1", limit: "10" },
    };
    const res = createMockRes();
    await planController.getPlans(req, res, (err) => {
      throw err;
    });
    assert.equal(res.statusCode, 200, `Expected 200 for ${roleName}, got ${res.statusCode}`);
  }
});
