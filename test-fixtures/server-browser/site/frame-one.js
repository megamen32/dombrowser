import {readConfig, makeFixture, childURL, observeChild, reportToParent, showBootFailure} from './fixture-common.js';

function start() {
  const config = readConfig();
  const fixture = makeFixture('frame-one', config, {counter: 0, input: '', child: null});
  const input = document.getElementById('frame-one-input');
  const result = document.getElementById('frame-one-result');
  const render = () => {const state = fixture.snapshot(); result.textContent = `counter=${state.counter}; input=${JSON.stringify(state.input)}`;};
  input.addEventListener('input', event => {fixture.update({input: input.value}); render(); fixture.action('frame-one-input', event, {value: input.value});});
  document.getElementById('frame-one-button').addEventListener('click', event => {
    const counter = fixture.snapshot().counter + 1;
    fixture.update({counter}); render(); fixture.action('frame-one-increment', event, {counter});
  });
  reportToParent(config, fixture);
  const url = childURL(config.primaryOrigin, '/frame-two.html', fixture);
  observeChild(document.getElementById('inner-frame'), url, 'frame-two', config, fixture, child => {
    fixture.update({child});
    if (child.error) fixture.fail(child.error);
    else if (child.ready && !fixture.snapshot().ready) fixture.ready();
  });
}

try {start();} catch (error) {showBootFailure(error);}
