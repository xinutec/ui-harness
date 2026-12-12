import { HttpErrorResponse, HttpEventType, type HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, tap, throwError } from 'rxjs';

import { Link } from './link';
import { silence } from './silence';

/**
 * Tells [[Link]] whether the server answers, from every request: an error
 * status is an answer, [[silence]] is not.
 */
export const linkInterceptor: HttpInterceptorFn = (req, next) => {
  const link = inject(Link);
  return next(req).pipe(
    tap((event) => {
      if (event.type === HttpEventType.Response) link.answered();
    }),
    catchError((err: unknown) => {
      if (err instanceof HttpErrorResponse) {
        if (silence(err.status)) link.unanswered();
        else link.answered();
      }
      return throwError(() => err);
    }),
  );
};
