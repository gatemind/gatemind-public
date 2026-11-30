<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { UiAlert, UiButton, UiConfirmDialog, UiField, UiOneTimeSecret } from '@gatemind/ui';
import { ApiError } from '../api/client';
import { describeFailure, formatDateTime } from '../messages';
import { useServices } from '../services';
import { type Role } from '../session';

// Users (FR-17): list, create (with a one-time initial password), change role, remove. The router
// only shows this screen to Owners and Admins; the server refuses everyone else regardless.
const { api, session } = useServices();

interface UserRow {
  id: string;
  email: string;
  role: Role;
  createdAt: string;
}

const ROLES: readonly Role[] = ['owner', 'admin', 'member'];

const users = ref<UserRow[]>([]);
const draftRoles = ref<Record<string, Role>>({});
const newEmail = ref('');
const newRole = ref<Role>('member');
const created = ref<{ email: string; password: string } | undefined>();
const busy = ref(false);
const failure = ref<string | undefined>();
const notice = ref<string | undefined>();

function explain(error: unknown): string {
  if (error instanceof ApiError && error.code === 'email_taken') {
    return 'A user with that email already exists.';
  }
  if (error instanceof ApiError && error.code === 'invalid_input') {
    return 'Enter a valid email address and a role.';
  }
  if (error instanceof ApiError && error.code === 'last_owner') {
    return 'The last Owner cannot be changed or removed.';
  }
  if (error instanceof ApiError && error.code === 'not_found') return 'That user no longer exists.';
  return describeFailure(error);
}

async function load(): Promise<void> {
  try {
    const result = await api.get<{ users: UserRow[] }>('/v1/users');
    users.value = result.users;
    draftRoles.value = Object.fromEntries(result.users.map((user) => [user.id, user.role]));
  } catch (error) {
    failure.value = explain(error);
  }
}

async function act(action: () => Promise<void>): Promise<void> {
  busy.value = true;
  failure.value = undefined;
  notice.value = undefined;
  try {
    await action();
  } catch (error) {
    failure.value = explain(error);
  } finally {
    busy.value = false;
  }
}

const createUser = (): Promise<void> =>
  act(async () => {
    const email = newEmail.value;
    const result = await api.post<{ initialPassword: string }>('/v1/users', {
      email,
      role: newRole.value,
    });
    created.value = { email, password: result.initialPassword };
    newEmail.value = '';
    await load();
  });

const saveRole = (user: UserRow): Promise<void> =>
  act(async () => {
    await api.put(`/v1/users/${encodeURIComponent(user.id)}/role`, {
      role: draftRoles.value[user.id],
    });
    notice.value = `The role of ${user.email} was changed.`;
    await load();
  });

const removeUser = (user: UserRow): Promise<void> =>
  act(async () => {
    await api.delete(`/v1/users/${encodeURIComponent(user.id)}`);
    notice.value = `${user.email} was removed.`;
    await load();
  });

onMounted(load);
</script>

<template>
  <h1 id="page-title" tabindex="-1" class="mb-4 text-2xl font-bold outline-none">Users</h1>
  <UiAlert v-if="failure !== undefined" kind="error">{{ failure }}</UiAlert>
  <UiAlert v-if="notice !== undefined" kind="success">{{ notice }}</UiAlert>

  <UiOneTimeSecret
    v-if="created !== undefined"
    :title="`Initial password for ${created.email}`"
    description="Give this to the person through a safe channel. It is shown only now."
    :values="[created.password]"
    @dismiss="created = undefined"
  />

  <section aria-labelledby="add-user-heading" class="mb-8">
    <h2 id="add-user-heading" class="mb-2 text-xl font-bold">Add a user</h2>
    <form class="max-w-md" @submit.prevent="createUser">
      <UiField v-model="newEmail" label="Email" type="email" autocomplete="off" inputmode="email" />
      <div class="mb-4">
        <label for="new-role" class="mb-1 block font-semibold">Role</label>
        <select
          id="new-role"
          v-model="newRole"
          class="block w-full rounded border border-gray-700 bg-white px-3 py-2 text-gray-900"
        >
          <option v-for="role in ROLES" :key="role" :value="role">{{ role }}</option>
        </select>
      </div>
      <UiButton type="submit" :busy="busy">Add user</UiButton>
    </form>
  </section>

  <section aria-labelledby="user-list-heading">
    <h2 id="user-list-heading" class="mb-2 text-xl font-bold">Everyone with access</h2>
    <div class="overflow-x-auto">
      <table class="w-full border-collapse text-left">
        <caption class="sr-only">
          Users of this instance
        </caption>
        <thead>
          <tr class="border-b-2 border-gray-700">
            <th scope="col" class="p-2">Email</th>
            <th scope="col" class="p-2">Role</th>
            <th scope="col" class="p-2">Added</th>
            <th scope="col" class="p-2">Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="user in users" :key="user.id" class="border-b border-gray-300 align-top">
            <td class="p-2">
              {{ user.email }}
              <strong v-if="user.id === session.state.userId"> (you)</strong>
            </td>
            <td class="p-2">
              <label :for="`role-${user.id}`" class="sr-only">Role for {{ user.email }}</label>
              <select
                :id="`role-${user.id}`"
                v-model="draftRoles[user.id]"
                class="rounded border border-gray-700 bg-white px-2 py-1 text-gray-900"
              >
                <option v-for="role in ROLES" :key="role" :value="role">{{ role }}</option>
              </select>
            </td>
            <td class="p-2">{{ formatDateTime(user.createdAt) }}</td>
            <td class="flex flex-wrap gap-2 p-2">
              <UiButton
                variant="secondary"
                :busy="busy"
                :disabled="draftRoles[user.id] === user.role"
                :aria-label="`Save role for ${user.email}`"
                @click="saveRole(user)"
              >
                Save role
              </UiButton>
              <UiConfirmDialog
                :trigger-label="`Remove ${user.email}`"
                title="Remove this user?"
                :description="`${user.email} will lose access and all of their sessions end. This cannot be undone.`"
                confirm-label="Remove user"
                @confirm="removeUser(user)"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
