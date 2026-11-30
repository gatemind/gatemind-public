import { describe, expect, it } from 'vitest';
import { SIGNED_OUT, openApp, signedInAs } from './test-support';

/** Story 1.13: the page frame. One main landmark, a skip link, navigation only when signed in. */
describe('App frame (Story 1.13)', () => {
  it('has one main landmark, a skip link and no navigation before sign-in', async () => {
    const { wrapper } = await openApp(SIGNED_OUT, '/');
    expect(wrapper.findAll('main')).toHaveLength(1);
    expect(wrapper.get('a[href="#main"]').text()).toBe('Skip to main content');
    expect(wrapper.find('nav').exists()).toBe(false);
    expect(wrapper.findAll('h1')).toHaveLength(1);
    expect(wrapper.get('h1').text()).toBe('Sign in');
    expect(wrapper.html()).not.toMatch(/\sstyle=/);
  });

  it('shows the Users link only to an Owner or Admin', async () => {
    const admin = await openApp(signedInAs('admin'), '/account');
    expect(admin.wrapper.get('nav').text()).toContain('Users');
    const member = await openApp(signedInAs('member'), '/account');
    expect(member.wrapper.get('nav').text()).not.toContain('Users');
  });

  it('shows an "unavailable" screen when the server cannot say what state it is in', async () => {
    const { wrapper } = await openApp({ 'GET /v1/setup/status': { status: 503 } }, '/');
    expect(wrapper.get('h1').text()).toBe('Gatemind is not reachable');
    expect(wrapper.text()).not.toContain('Sign in');
  });

  it('shows a page-not-found screen for an unknown address', async () => {
    const { wrapper } = await openApp(SIGNED_OUT, '/nothing/here');
    expect(wrapper.get('h1').text()).toBe('Page not found');
  });
});
