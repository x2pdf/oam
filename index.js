import 'react-native-get-random-values';
import './crypto-polyfill';
import './crypto-polyfill-esm';
import './src/utils/installLogger';
import './src/arweave/upload/backgroundUploadTask';
import { registerRootComponent } from 'expo';
import App from './App';

registerRootComponent(App);
