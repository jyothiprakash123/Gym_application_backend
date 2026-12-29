const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../src/config/db");
const gymController = require("../src/controllers/gymController");
const notificationService = require("../src/services/notificationService");

function createMockRes() {
  return {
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
}

function mockClientFactory(executedQueries) {
  let released = false;
  return {
    isReleased: () => released,
    client: {
      async query(sql, params = []) {
        executedQueries.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
          return { rows: [] };
        }
        if (sql.includes("INSERT INTO gyms")) {
          return {
            rows: [
              {
                id: "gym-101",
                owner_id: params[0],
                name: params[1],
                email: params[3],
                phone: params[4],
                is_active: true,
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO branches")) {
          return {
            rows: [
              {
                id: "branch-101",
                name: "Main Branch",
                gym_id: params[0],
                is_active: true,
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO users")) {
          return {
            rows: [
              {
                id: "user-101",
                email: params[0],
                full_name: params[2],
                phone: params[3],
                role_id: params[4],
                gym_id: params[5],
                branch_id: params[6],
                can_create_gym: params[7],
                is_active: true,
              },
            ],
          };
        }
        if (sql.includes("UPDATE gyms SET owner_id")) {
          return { rows: [{ owner_id: params[0] }] };
        }
        return { rows: [] };
      },
      release() {
        released = true;
      },
    },
  };
}

test("GYM-01: createGym without createUser creates only gym and default branch", async (t) => {
  const executedQueries = [];
  const { client, isReleased } = mockClientFactory(executedQueries);
  t.mock.method(pool, "connect", async () => client);
  const gymCreatedMock = t.mock.method(notificationService, "sendGymCreated", async () => ({ id: "job-1" }));

  const req = {
    user: { id: "sysadmin-1", role_name: "system-admin" },
    body: {
      name: "Iron Pulse Gym",
      email: "owner@ironpulse.com",
      phone: "9876543210",
      city: "Madurai",
      state: "Tamil Nadu",
      country: "India",
    },
  };
  const res = createMockRes();

  await gymController.createGym(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Gym created successfully");
  assert.equal(res.body.data.gym.id, "gym-101");
  assert.equal(res.body.data.defaultBranch.id, "branch-101");
  assert.equal(res.body.data.user, undefined);
  assert.equal(isReleased(), true);
  assert.ok(executedQueries.some((q) => q.sql === "COMMIT"));
  assert.equal(gymCreatedMock.mock.callCount(), 1);
});

test("GYM-02: createGym with createUser + useGymContactForUser uses gym email and phone for user", async (t) => {
  const executedQueries = [];
  const { client, isReleased } = mockClientFactory(executedQueries);
  t.mock.method(pool, "connect", async () => client);
  const onboardingMock = t.mock.method(notificationService, "sendGymOnboardingCredentials", async () => ({ id: "job-2" }));
  t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("FROM roles WHERE id =")) {
      return { rows: [{ id: "role-super-admin", name: "super-admin" }] };
    }
    if (sql.includes("FROM users WHERE LOWER(email)")) {
      return { rows: [] };
    }
    return { rows: [] };
  });

  const req = {
    user: { id: "sysadmin-1", role_name: "system-admin" },
    body: {
      name: "FlexAura Studio",
      email: "Owner@FlexAura.com",
      phone: "9876543210",
      city: "Chennai",
      state: "Tamil Nadu",
      country: "India",
      createUser: true,
      useGymContactForUser: true,
      user: {
        fullName: "Arun Kumar",
        password: "Password@123",
        roleId: "00000000-0000-0000-0000-000000000002",
        canCreateGym: true,
      },
    },
  };
  const res = createMockRes();

  await gymController.createGym(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Gym and associated user created successfully");
  assert.equal(res.body.data.user.email, "owner@flexaura.com");
  assert.equal(res.body.data.user.phone, "9876543210");
  assert.equal(res.body.data.user.full_name, "Arun Kumar");
  assert.equal(res.body.data.user.can_create_gym, true);
  assert.equal(res.body.data.gym.owner_id, "user-101");
  assert.equal(isReleased(), true);
  assert.ok(executedQueries.some((q) => q.sql === "COMMIT"));
  assert.equal(onboardingMock.mock.callCount(), 1);
});

test("GYM-03: createGym with createUser + useGymContactForUser=false uses separate user email and phone", async (t) => {
  const executedQueries = [];
  const { client, isReleased } = mockClientFactory(executedQueries);
  t.mock.method(pool, "connect", async () => client);
  t.mock.method(notificationService, "sendGymOnboardingCredentials", async () => ({ id: "job-3" }));
  t.mock.method(notificationService, "sendGymCreated", async () => ({ id: "job-4" }));
  t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("FROM roles WHERE name = 'super-admin'")) {
      return { rows: [{ id: "role-super-admin", name: "super-admin" }] };
    }
    if (sql.includes("FROM users WHERE LOWER(email)")) {
      return { rows: [] };
    }
    return { rows: [] };
  });

  const req = {
    user: { id: "sysadmin-1", role_name: "system-admin" },
    body: {
      name: "Peak Fitness",
      email: "contact@peakfitness.com",
      phone: "9876543210",
      createUser: true,
      useGymContactForUser: false,
      user: {
        fullName: "Priya Sharma",
        email: "priya@peakfitness.com",
        phone: "9123456789",
        password: "Password@123",
      },
    },
  };
  const res = createMockRes();

  await gymController.createGym(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.user.email, "priya@peakfitness.com");
  assert.equal(res.body.data.user.phone, "9123456789");
  assert.equal(res.body.data.gym.email, "contact@peakfitness.com");
  assert.equal(isReleased(), true);
});

test("GYM-04: createGym with duplicate user email returns 409 and does not insert gym", async (t) => {
  let connectCalled = false;
  t.mock.method(pool, "connect", async () => {
    connectCalled = true;
    throw new Error("Should not open transaction on duplicate user");
  });
  t.mock.method(pool, "query", async (sql) => {
    if (sql.includes("FROM roles WHERE name = 'super-admin'")) {
      return { rows: [{ id: "role-super-admin", name: "super-admin" }] };
    }
    if (sql.includes("FROM users WHERE LOWER(email)")) {
      return { rows: [{ id: "existing-user-1" }] };
    }
    return { rows: [] };
  });

  const req = {
    user: { id: "sysadmin-1", role_name: "system-admin" },
    body: {
      name: "Peak Fitness",
      email: "existing@peakfitness.com",
      phone: "9876543210",
      createUser: true,
      useGymContactForUser: true,
      user: {
        fullName: "Priya Sharma",
        password: "Password@123",
      },
    },
  };
  const res = createMockRes();

  await gymController.createGym(req, res, (err) => {
    throw err;
  });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.equal(connectCalled, false);
});
